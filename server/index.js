const http = require('node:http');
const { query, testConnection } = require('./db');
const sim = require('./sim');
const { ensureAuditTable, ensureSettlementMetadata } = require('./d_service');
const { ensureMiniappPaymentTables } = require('./miniapp_payments');
const { ensureMiniappUserTables, resolveAuthUser } = require('./miniapp_users');
const { ensureAdminAuthTables } = require('./admin_auth');
const { corsHeaders, json, sendText, readRawBody, parseJsonChunks, serveStatic } = require('./middleware/http_utils');
const { GET_ADMIN_PERMS, POST_ADMIN_PERMS, enforceAdminRoutePerm, requireAdminAuth } = require('./middleware/auth');
const { createStreamHandlers } = require('./routes/stream');
const authRoutes = require('./routes/auth');
const { createSimOpsRoutes } = require('./routes/sim_ops');
const ordersRoutes = require('./routes/orders');
const miniappRoutes = require('./routes/miniapp');

const PORT = Number(process.env.PORT || process.env.WEB_PORT || 5180);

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

const stream = createStreamHandlers({ sim, query, requireAdminAuth, resolveAuthUser });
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

const server = http.createServer(async (req, res) => {
  res._req = req;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;

  // ---- 写接口 ----
  if (req.method === 'POST') {
    const fn = posts[path];
    if (!fn) return json(res, 404, { error: 'not found', path });
    try {
      const chunks = await readRawBody(req);
      await enforceAdminRoutePerm(query, req, POST_ADMIN_PERMS, path);
      const body = parseJsonChunks(chunks);
      json(res, 200, await fn(body, req, res));
    } catch (e) {
      const statusCode = e.statusCode ?? 500;
      if (statusCode >= 500) console.error('[api:post]', path, e.message);
      json(res, statusCode, { error: e.message, field: e.field, code: e.code });
    }
    return;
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

  try {
    await enforceAdminRoutePerm(query, req, GET_ADMIN_PERMS, path);
    const data = await handler(url, res, req);
    if (data !== undefined) json(res, 200, data);
  } catch (e) {
    const statusCode = e.statusCode ?? 500;
    if (statusCode >= 500) console.error('[api]', path, e.message);
    json(res, statusCode, { error: e.message, code: e.code });
  }
});

stream.startSseBroadcast();

(async () => {
  const v = await testConnection();
  console.log(`[api] MySQL ${v.v} 已连接`);

  await ensureAuditTable(query);
  await ensureSettlementMetadata(query);
  await ensureMiniappPaymentTables(query);
  await ensureMiniappUserTables(query);
  await ensureAdminAuthTables(query);
  await sim.start();

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[drone-twin] 统一服务已就绪: http://127.0.0.1:${PORT}`);
    console.log(`[drone-twin] 实时流 SSE:    http://127.0.0.1:${PORT}/api/stream`);
  });

  // 遥测只保留 3 天：启动清一次，之后每小时清一次
  const prune = async () => {
    try {
      const r = await query('DELETE FROM telemetry_1s WHERE ts < NOW() - INTERVAL 3 DAY');
      if (r.affectedRows) console.log(`[api] 清理过期遥测 ${r.affectedRows} 行`);
    } catch (e) {
      /* ignore */
    }
  };
  prune();
  setInterval(prune, 3600 * 1000);
})().catch((e) => {
  console.error('[api] 启动失败：', e);
  process.exit(1);
});
