const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { pool, query, testConnection, drainDatabase } = require('./db');
const { AppError } = require('./lib/errors');
const { logger } = require('./lib/logger');
const { startRedis, closeRedis } = require('./lib/redis');
const { invalidateReports } = require('./lib/report_cache');
const sim = require('./sim');
const { ensureAuditTable, ensureSettlementMetadata } = require('./d_service');
const { ensureMiniappPaymentTables } = require('./miniapp_payments');
const { ensureMiniappUserTables, resolveAuthUser, liveMiniappSessionTokens } = require('./miniapp_users');
const { ensureAdminAuthTables, liveAdminSessionTokens } = require('./admin_auth');
const { corsHeaders, json, sendText, readRawBody, parseJsonChunks, serveStatic, withRequestContext } = require('./middleware/http_utils');
const { GET_ADMIN_PERMS, POST_ADMIN_PERMS, enforceAdminRoutePerm, requireAdminAuth } = require('./middleware/auth');
const { createStreamHandlers } = require('./routes/stream');
const authRoutes = require('./routes/auth');
const { createSimOpsRoutes } = require('./routes/sim_ops');
const ordersRoutes = require('./routes/orders');
const miniappRoutes = require('./routes/miniapp');

const PORT = Number(process.env.PORT || process.env.WEB_PORT || 5180);
const log = logger.child({ module: 'http' });
const SHUTDOWN_TIMEOUT_MS = 10_000;

const REPORT_WRITES = new Set([
  '/api/orders/new', '/api/orders/split-demo', '/api/miniapp/order',
  '/api/orders/dispatch', '/api/orders/redispatch', '/api/orders/confirm',
  '/api/orders/release', '/api/b/confirm', '/api/miniapp/order/cancel',
  '/api/miniapp/payment/confirm', '/api/settle', '/api/d/settle-batch',
  '/api/cost/param', '/api/cost/reset',
]);

function mergeRoutes(...maps) {
  const out = {};
  for (const m of maps) {
    for (const [k, fn] of Object.entries(m)) {
      if (Object.hasOwn(out, k)) throw new Error(`Duplicate route registration: ${k}`);
      out[k] = fn;
    }
  }
  return out;
}

const stream = createStreamHandlers({
  sim, query, requireAdminAuth, resolveAuthUser, liveAdminSessionTokens, liveMiniappSessionTokens,
});
const simOpsRoutes = createSimOpsRoutes({ getStreamStats: stream.getStreamStats });

const routes = mergeRoutes(
  simOpsRoutes.getRoutes,
  ordersRoutes.getRoutes,
  authRoutes.getRoutes,
  miniappRoutes.getRoutes
);

const posts = mergeRoutes(
  simOpsRoutes.postRoutes,
  ordersRoutes.postRoutes,
  authRoutes.postRoutes,
  miniappRoutes.postRoutes
);

let shuttingDown = false;
const activeRequests = new Set();
const handle = withRequestContext(async (req, res, url) => {
  if (shuttingDown) {
    res.setHeader('Connection', 'close');
    throw new AppError('服务正在停止', 503);
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const path = url.pathname;

  // ---- 写接口 ----
  if (req.method === 'POST') {
    const fn = posts[path];
    if (!fn) return json(res, 404, { error: 'not found', path });
    const chunks = await readRawBody(req);
    if (res.destroyed) return;
    await enforceAdminRoutePerm(query, req, POST_ADMIN_PERMS, path);
    const body = parseJsonChunks(chunks);
    const result = await fn(body, req, res);
    if (REPORT_WRITES.has(path) && result?.ok !== false) await invalidateReports();
    return json(res, 200, result);
  }

  // ---- 静态资源（同源统一托管） ----
  if (!path.startsWith('/api')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'method not allowed');
    }
    return serveStatic(req, res, path);
  }

  // ---- SSE 实时流 ----
  if (path === '/api/stream') return stream.handleAdminStream(req, res);
  if (path === '/api/miniapp/stream') return stream.handleMiniappStream(url, req, res);

  // ---- 读接口 ----
  if (path.startsWith('/api/a/health/')) return simOpsRoutes.handleDroneHealth(path, req, res);

  const handler = routes[path];
  if (!handler) return json(res, 404, { error: 'not found', path });

  await enforceAdminRoutePerm(query, req, GET_ADMIN_PERMS, path);
  const data = await handler(url, res, req);
  if (data !== undefined) json(res, 200, data);
}, log);

const server = http.createServer((req, res) => {
  const task = handle(req, res);
  activeRequests.add(task);
  task.then(() => activeRequests.delete(task), (err) => fatal('request handler failed', err));
});

server.on('clientError', (err, socket) => {
  const requestId = randomUUID();
  log.warn({ err, requestId }, 'HTTP parser rejected a connection');
  if (!socket.writable || err.code === 'ECONNRESET') return socket.destroy();
  const status = err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\nX-Request-Id: ${requestId}\r\n\r\n`);
});

let stopSimulation;
let pruneTimer;
let pruneTask;

async function pruneTelemetry() {
  try {
    const result = await query('DELETE FROM telemetry_1s WHERE ts < NOW() - INTERVAL 3 DAY');
    if (result.affectedRows) log.info({ rows: result.affectedRows }, 'expired telemetry deleted');
  } catch (err) {
    log.warn({ err }, 'telemetry cleanup failed');
  }
}

function schedulePrune() {
  if (pruneTask) return;
  pruneTask = pruneTelemetry().finally(() => { pruneTask = undefined; });
}

async function start() {
  const v = await testConnection();
  log.info({ mysqlVersion: v.v }, 'MySQL connected');

  await ensureAuditTable(query);
  await ensureSettlementMetadata(query);
  await ensureMiniappPaymentTables(query);
  await ensureMiniappUserTables(query);
  await ensureAdminAuthTables(query);
  if (shuttingDown) return;
  stopSimulation = await sim.start();
  if (shuttingDown) return stopSimulation();

  void startRedis();
  stream.startSseBroadcast();
  server.listen(PORT, '127.0.0.1', () => {
    log.info({ host: '127.0.0.1', port: server.address().port }, 'drone-twin ready');
  });

  schedulePrune();
  pruneTimer = setInterval(schedulePrune, 3600 * 1000);
}

function fatal(message, err) {
  log.fatal({ err }, message);
  process.exit(1);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutdown started');
  const deadline = setTimeout(() => fatal('shutdown timed out'), SHUTDOWN_TIMEOUT_MS);
  const closed = new Promise((resolve, reject) => server.close((error) => {
    if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') return reject(error);
    resolve();
  }));
  clearInterval(pruneTimer);
  try {
    const requestsDrained = Promise.all(activeRequests);
    const simulationDrained = stopSimulation?.(requestsDrained);
    stream.stop();
    await Promise.all([startup, closed, simulationDrained, pruneTask, requestsDrained]);
    closeRedis();
    await drainDatabase();
    await pool.end();
    log.info('shutdown completed');
  } catch (err) {
    fatal('shutdown failed', err);
  } finally {
    clearTimeout(deadline);
  }
}

server.on('error', (err) => fatal('HTTP server failed', err));
process.on('uncaughtException', (err) => fatal('uncaught exception', err));
process.on('unhandledRejection', (err) => fatal('unhandled rejection', err));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
const startup = start();
startup.catch((err) => fatal('startup failed', err));
