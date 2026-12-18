const { loadDotEnvFallback, readEnv } = require('./lib/env');

loadDotEnvFallback();
const environment = readEnv();
const { lanNetworks, allowLanPeer } = require('./lib/lan');
const networks = process.argv.includes('--lan') ? lanNetworks() : new Map();
const listenHost = networks.size ? '0.0.0.0' : '127.0.0.1';

const { pool, query, testConnection, drainDatabase } = require('./db');
const { logger } = require('./lib/logger');
const { createGateway, parseBody, takeOverResponse } = require('./lib/gateway');
const { migrateDatabase } = require('./lib/migrations');
const { startRedis, closeRedis } = require('./lib/redis');
const { invalidateReports } = require('./lib/report_cache');
const sim = require('./sim');
const { initializeMiniappDemoAccounts, requireAuthUser, resolveAuthUser, liveMiniappSessionTokens } = require('./miniapp_users');
const { initializeAdminAccounts, liveAdminSessionTokens } = require('./admin_auth');
const { GET_ADMIN_PERMS, POST_ADMIN_PERMS, enforceAdminRoutePerm, requireAdminAuth } = require('./middleware/auth');
const { createStreamHandlers } = require('./routes/stream');
const { synthesizeSpeechWav, closeLocalTts } = require('./local_tts');
const authRoutes = require('./routes/auth');
const { createSimOpsRoutes } = require('./routes/sim_ops');
const ordersRoutes = require('./routes/orders');
const miniappRoutes = require('./routes/miniapp');
const { empty, getSchemas, postSchemas, droneHealthParams, validateInput } = require('./routes/schemas');

const log = logger.child({ module: 'http' });
const SHUTDOWN_TIMEOUT_MS = 10_000;

const MINIAPP_SESSION_ROUTES = new Set([
  '/api/miniapp/me', '/api/miniapp/orders', '/api/miniapp/order/track',
  '/api/miniapp/bills', '/api/miniapp/profit',
  '/api/miniapp/profile', '/api/miniapp/cert/apply', '/api/miniapp/plots/save', '/api/miniapp/plots/delete',
  '/api/miniapp/order', '/api/miniapp/order/pay', '/api/miniapp/payment/confirm', '/api/miniapp/order/cancel',
  '/api/pilot/register',
]);
const REPORT_WRITES = new Set([
  '/api/orders/demo-pair', '/api/orders/new', '/api/orders/split-demo', '/api/miniapp/order',
  '/api/orders/dispatch', '/api/orders/redispatch', '/api/orders/confirm',
  '/api/orders/release', '/api/orders/cancel', '/api/b/confirm', '/api/miniapp/order/cancel',
  '/api/miniapp/payment/confirm', '/api/settle', '/api/d/settle-batch',
  '/api/cost/param', '/api/cost/reset',
]);

function mergeRoutes(...maps) {
  const out = {};
  for (const map of maps) {
    for (const [route, handler] of Object.entries(map)) {
      if (Object.hasOwn(out, route)) throw new Error(`Duplicate route registration: ${route}`);
      out[route] = handler;
    }
  }
  return out;
}

const stream = createStreamHandlers({
  sim, query, requireAdminAuth, resolveAuthUser, liveAdminSessionTokens, liveMiniappSessionTokens,
});
const simOpsRoutes = createSimOpsRoutes({ getStreamStats: stream.getStreamStats });
const routeModules = [simOpsRoutes, ordersRoutes, authRoutes, miniappRoutes];
const routes = mergeRoutes(...routeModules.map((module) => module.getRoutes));
const posts = mergeRoutes(...routeModules.map((module) => module.postRoutes));

let shuttingDown = false;
const activeRequests = new Set();

function track(handler) {
  return async (request, reply) => {
    const task = handler(request, reply);
    activeRequests.add(task);
    try {
      return await task;
    } finally {
      activeRequests.delete(task);
    }
  };
}

async function authorize(request, permissions, route) {
  const adminSession = await enforceAdminRoutePerm(query, request.raw, permissions, route);
  if (MINIAPP_SESSION_ROUTES.has(route)) return (await requireAuthUser(query, request.raw)).user;
  return adminSession?.user ?? null;
}

function registerRoutes(app) {
  for (const [path, handler] of Object.entries(routes)) {
    const schema = getSchemas[path] || empty;
    app.get(path, track(async (request, reply) => {
      const user = await authorize(request, GET_ADMIN_PERMS, path);
      const input = validateInput(schema, request.query, 'query');
      return handler(input, reply, request.raw, user);
    }));
  }

  for (const [path, handler] of Object.entries(posts)) {
    const schema = postSchemas[path];
    if (!schema) throw new Error(`Missing body schema for ${path}`);
    app.post(path, track(async (request, reply) => {
      const user = await authorize(request, POST_ADMIN_PERMS, path);
      if (reply.raw.destroyed) return;
      const input = validateInput(schema, parseBody(request.body), 'body');
      const result = await handler(input, request.raw, reply.raw, user);
      if (REPORT_WRITES.has(path) && result?.ok !== false) await invalidateReports();
      return result;
    }));
  }

  // Wildcard keeps the historical health suffix, including encoded device IDs.
  app.get('/api/a/health/*', track(async (request) => {
    await requireAdminAuth(query, request.raw, ['A']);
    return simOpsRoutes.handleDroneHealth(validateInput(droneHealthParams, { droneId: request.params['*'] }, 'params'));
  }));

  app.post('/api/tts', track(async (request, reply) => {
    const body = parseBody(request.body);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) return reply.code(400).send({ error: 'text required' });
    const wav = await synthesizeSpeechWav(text);
    if (!wav || !wav.length) return reply.code(204).send();
    return reply
      .header('Content-Type', 'audio/wav')
      .header('Cache-Control', 'no-store')
      .send(wav);
  }));

  const streamOptions = { compress: false, exposeHeadRoute: false };
  app.get('/api/stream', streamOptions, track(async (request, reply) =>
    stream.handleAdminStream(request.raw, reply.raw, () => takeOverResponse(reply))));
  app.get('/api/miniapp/stream', streamOptions, track(async (request, reply) => {
    const { token } = validateInput(getSchemas['/api/miniapp/stream'], request.query, 'query');
    return stream.handleMiniappStream(token, request.raw, reply.raw, () => takeOverResponse(reply));
  }));
}

const app = createGateway({ log, allowedOrigins: environment.allowedOrigins, isStopping: () => shuttingDown, registerRoutes });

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
  await app.ready();
  if (shuttingDown) return;
  const v = await testConnection();
  log.info({ mysqlVersion: v.v }, 'MySQL connected');

  await migrateDatabase(pool, { onApplied: (migration) => log.info({ migration }, 'database migration applied') });
  if (shuttingDown) return;
  await initializeMiniappDemoAccounts(query);
  await initializeAdminAccounts(query);
  if (shuttingDown) return;
  stopSimulation = await sim.start();
  if (shuttingDown) return stopSimulation();

  void startRedis();
  stream.startSseBroadcast();
  if (networks.size) {
    app.server.prependListener('connection', socket => {
      if (!allowLanPeer(networks, socket.localAddress, socket.remoteAddress)) socket.destroy();
    });
  }
  await app.listen({ port: environment.port, host: listenHost });
  if (shuttingDown) return;
  log.info({ host: listenHost, port: app.server.address().port }, 'drone-twin ready');
  schedulePrune();
  pruneTimer = setInterval(schedulePrune, 3600 * 1000);
}

function fatal(message, err) {
  log.fatal({ err, migration: err?.migration }, message);
  process.exit(1);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutdown started');
  const deadline = setTimeout(() => fatal('shutdown timed out'), SHUTDOWN_TIMEOUT_MS);
  clearInterval(pruneTimer);
  try {
    const closed = app.close();
    const requestsDrained = Promise.allSettled(activeRequests);
    const simulationDrained = stopSimulation?.(requestsDrained);
    stream.stop();
    await Promise.all([startup, closed, simulationDrained, pruneTask, requestsDrained]);
    closeLocalTts();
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

app.server.on('error', (err) => fatal('HTTP server failed', err));
process.on('uncaughtException', (err) => fatal('uncaught exception', err));
process.on('unhandledRejection', (err) => fatal('unhandled rejection', err));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
const startup = start();
startup.catch((err) => fatal('startup failed', err));
