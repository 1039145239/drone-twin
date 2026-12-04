const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { scryptSync } = require('node:crypto');
const { test } = require('node:test');
const { Writable } = require('node:stream');
const { AppError } = require('../server/lib/errors');
const { createLogger } = require('../server/lib/logger');
const { corsHeaders, json, readRawBody, parseJsonChunks, withRequestContext, serveStatic } = require('../server/middleware/http_utils');
const { escapeCsvCell } = require('../server/d_service');
const { ensureAdminAuthTables, getDemoAdminAccounts, loginAdminUser, logoutAdminUser, resolveAdminSession } = require('../server/admin_auth');
const { ensureMiniappUserTables, getDemoAccounts, resolveAuthUser, sendVerificationCode } = require('../server/miniapp_users');
const { createStreamHandlers } = require('../server/routes/stream');

async function listen(t, handler, log = createLogger(new Writable({ write(_chunk, _encoding, done) { done(); } }))) {
  const server = http.createServer(withRequestContext(handler, log));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function setEnv(t, changes) {
  for (const [name, value] of Object.entries(changes)) {
    const original = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
}

test('request diagnostics preserve business errors and redact system details', async (t) => {
  const records = [];
  const log = createLogger(new Writable({ write(chunk, encoding, done) {
    records.push(JSON.parse(chunk.toString()));
    done();
  } }));
  const base = await listen(t, async (req, res, url) => {
    if (url.pathname === '/system') {
      req.userId = 'test-user';
      throw Object.assign(new Error('private SQL details\n    at private-sql'), { code: 'ER_PARSE_ERROR', sql: 'private SQL' });
    }
    if (url.pathname === '/business') throw new AppError('缺少名称', 400, { code: 'INVALID_NAME', field: 'name' });
    return json(res, 200, parseJsonChunks(await readRawBody(req, 12)));
  }, log);

  const failed = await fetch(`${base}/system?token=private-query-token`);
  const requestId = failed.headers.get('x-request-id');
  assert.ok(requestId);
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: '服务器内部错误', code: 'INTERNAL_ERROR', requestId });
  assert.ok(records.some((row) => row.requestId === requestId && row.userId === 'test-user' && row.durationMs >= 0));
  log.info({ payload: { password: 'private-password', token: 'private-token', cookie: 'private-cookie', authorization: 'private-auth', idCard: 'private-id' } }, 'redaction check');
  assert.doesNotMatch(JSON.stringify(records), /private-/i);

  const business = await fetch(`${base}/business`);
  assert.equal(business.status, 400);
  assert.deepEqual(await business.json(), { error: '缺少名称', code: 'INVALID_NAME', field: 'name' });

  const malformed = await fetch(`${base}/body`, { method: 'POST', body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, 'INVALID_JSON');

  const oversized = await fetch(`${base}/body`, { method: 'POST', body: 'x'.repeat(13) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, 'PAYLOAD_TOO_LARGE');

  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/body`, { method: 'POST' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write('1234567');
    req.end('8901234');
  });
  assert.equal(chunkedStatus, 413);
});

test('CORS preflight and responses use the configured origin allowlist', async (t) => {
  setEnv(t, { CORS_ALLOWED_ORIGINS: ' https://console.example.test, https://ops.example.test ' });
  const base = await listen(t, (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req)).end();
      return;
    }
    json(res, 200, {});
  });
  const allowed = await fetch(base, { method: 'OPTIONS', headers: { Origin: 'https://ops.example.test' } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://ops.example.test');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  const blocked = await fetch(base, { headers: { Origin: 'https://other.example.test' } });
  await blocked.text();
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  assert.equal(blocked.headers.get('access-control-allow-credentials'), null);
  assert.equal(blocked.headers.get('vary'), 'Origin');
});

test('static pages and assets support validators and keep server files private', async (t) => {
  const base = await listen(t, (req, res, url) => serveStatic(req, res, url.pathname));
  const head = await fetch(`${base}/vendor/three/three.module.js`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.match(head.headers.get('cache-control'), /must-revalidate/);
  const etag = head.headers.get('etag');
  assert.ok(etag);
  const cached = await fetch(`${base}/vendor/three/three.module.js`, { headers: { 'If-None-Match': `"other", ${etag.slice(2)}` } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');
  assert.equal(cached.headers.get('etag'), etag);
  const page = await fetch(`${base}/miniapp`, { method: 'HEAD' });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const privateFile = await fetch(`${base}/server/index.js`, { method: 'HEAD' });
  assert.equal(privateFile.status, 404);
  const optionalIcon = await fetch(`${base}/favicon.ico`);
  assert.equal(optionalIcon.status, 204);
});

test('CSV quotes formula-like text while keeping numbers and normal quoting intact', () => {
  for (const value of ['=2+3', '+2+3', '-2+3', '@SUM(A1)', '\tbegin', '  ＝2+3']) {
    assert.equal(escapeCsvCell(value), "'" + value);
  }
  assert.equal(escapeCsvCell(-18.25), '-18.25');
  assert.equal(escapeCsvCell('-18.25'), '-18.25');
  assert.equal(escapeCsvCell('label,"quoted"'), '"label,""quoted"""');
});

test('production demo gates exclude existing demo sessions and seed only the configured administrator', async (t) => {
  setEnv(t, {
    NODE_ENV: 'production', SEED_ADMIN_ACCOUNTS: 'true', DEMO_MINIAPP_ENABLED: 'true',
    BOOTSTRAP_ADMIN_USERNAME: undefined, BOOTSTRAP_ADMIN_PASSWORD: undefined,
  });
  const queries = [];
  const query = async (sql, values) => {
    queries.push({ sql, values });
    if (sql.startsWith('SELECT id FROM admin_user WHERE is_super')) return [{ id: 'ADM-SUPER-01' }];
    if (sql.includes('FROM admin_session s')) return [{ token: 'x', id: 'ADM-SUPER-01', status: 'active', expires_at: Date.now() + 1000 }];
    if (sql.includes('FROM miniapp_session s')) return [{ token: 'test-session-012345', id: 'U-DEMO-ZHANG', remaining_ms: 1000 }];
    return [];
  };
  assert.deepEqual(getDemoAdminAccounts(), []);
  assert.deepEqual(await getDemoAccounts(query), { accounts: [] });
  assert.throws(() => sendVerificationCode(), { code: 'SMS_UNAVAILABLE' });
  assert.equal(await resolveAdminSession(query, { headers: { cookie: 'dt_admin_sid=x' } }), null);
  assert.equal(await resolveAuthUser(query, { headers: { authorization: 'Bearer test-session-012345' } }), null);
  await assert.rejects(ensureAdminAuthTables(query), { code: 'ADMIN_BOOTSTRAP_REQUIRED' });
  await ensureMiniappUserTables(query);
  assert.equal(queries.some(({ sql }) => sql.includes('INSERT INTO miniapp_user')), false);
  process.env.BOOTSTRAP_ADMIN_USERNAME = 'production-operator';
  process.env.BOOTSTRAP_ADMIN_PASSWORD = 'a-long-test-password';
  await ensureAdminAuthTables(query);
  const inserts = queries.filter(({ sql }) => sql.includes('INSERT INTO admin_user'));
  assert.deepEqual(inserts.map(({ values }) => values[1]), ['production-operator']);
});

test('admin session and logout cookies follow TLS and the explicit secure setting', async (t) => {
  setEnv(t, { COOKIE_SECURE: undefined, TRUST_PROXY: undefined });
  const salt = 'test-salt';
  const derived = scryptSync('a-test-password', salt, 64).toString('hex');
  const query = async (sql) => sql.startsWith('SELECT * FROM admin_user WHERE')
    ? [{ id: 'ADM-TEST', status: 'active', password_hash: `${salt}:${derived}` }] : [];
  const body = { username: 'test-operator', password: 'a-test-password' };
  let cookie;
  const req = { headers: { 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '127.0.0.1' } };
  const res = { req, setHeader: (_name, value) => { cookie = value; } };
  await loginAdminUser(query, body, res, undefined, (run) => run(query));
  assert.doesNotMatch(cookie, /; Secure/);
  process.env.TRUST_PROXY = 'true';
  await loginAdminUser(query, body, res, undefined, (run) => run(query));
  assert.match(cookie, /; Secure$/);
  assert.equal(req.userId, 'ADM-TEST');
  await logoutAdminUser(query, req, res);
  assert.match(cookie, /Max-Age=0; Secure$/);
  delete process.env.TRUST_PROXY;
  process.env.COOKIE_SECURE = 'true';
  req.headers = {};
  await logoutAdminUser(query, req, res);
  assert.match(cookie, /Max-Age=0; Secure$/);
});

test('stopping SSE closes both open streams and prevents a pending login from opening a new stream', async (t) => {
  let finishAuth;
  let beginAuth;
  const authStarted = new Promise((resolve) => { beginAuth = resolve; });
  const stream = createStreamHandlers({
    sim: { snapshot: () => ({ drones: [] }) },
    requireAdminAuth: async (_query, req) => {
      if (req.headers['x-pending-auth']) {
        beginAuth();
        await new Promise((resolve) => { finishAuth = resolve; });
      }
      return { token: 'admin-test-token' };
    },
    resolveAuthUser: async () => ({ user: { id: 'miniapp-test' }, token: 'miniapp-test-token' }),
    liveAdminSessionTokens: async (_query, tokens) => new Set(tokens),
    liveMiniappSessionTokens: async (_query, tokens) => new Set(tokens),
  });
  const base = await listen(t, (req, res, url) => url.pathname === '/admin'
    ? stream.handleAdminStream(req, res) : stream.handleMiniappStream(url, req, res));
  t.after(() => { stream.stop(); finishAuth?.(); });
  stream.startSseBroadcast();
  const admin = await fetch(`${base}/admin`);
  const miniapp = await fetch(`${base}/miniapp`);
  const pending = fetch(`${base}/admin`, { headers: { 'X-Pending-Auth': '1' } });
  await authStarted;
  stream.stop();
  finishAuth();
  assert.match(await admin.text(), /data: {"drones":\[\]}/);
  assert.match(await miniapp.text(), /data: {"ts":\d+,"drones":\[\]}/);
  const rejected = await pending;
  assert.equal(rejected.status, 503);
  assert.equal((await rejected.json()).code, 'INTERNAL_ERROR');
});
