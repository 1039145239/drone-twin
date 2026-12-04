const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { scryptSync } = require('node:crypto');
const { test } = require('node:test');
const redisService = require('../server/lib/redis');
const { readSession, evictSessionCache } = require('../server/lib/session_cache');
const { loginAdminUser } = require('../server/admin_auth');
const { createStreamHandlers } = require('../server/routes/stream');

function fixture(t) {
  const prior = process.env.REDIS_ENABLED;
  process.env.REDIS_ENABLED = 'true';
  t.after(() => {
    if (prior === undefined) delete process.env.REDIS_ENABLED;
    else process.env.REDIS_ENABLED = prior;
  });
  const entries = new Map();
  let now = 10_000;
  const client = {
    async eval(script, keyCount, epochKey, ...rest) {
      if (script.includes("redis.call('DEL'")) {
        entries.set(epochKey, { value: rest[keyCount - 1], expiresAt: Infinity });
        for (const key of rest.slice(0, keyCount - 1)) entries.delete(key);
        return 1;
      }
      const [key, epoch, payload, deadline] = rest;
      if (rest.length === 2) {
        if (!entries.has(epochKey)) entries.set(epochKey, { value: epoch, expiresAt: Infinity });
        const hit = entries.get(key);
        return [entries.get(epochKey).value, hit?.expiresAt > now ? hit.value : null, now];
      }
      if (entries.get(epochKey)?.value !== epoch || deadline <= now) return 0;
      entries.set(key, { value: payload, expiresAt: deadline });
      return 1;
    },
  };
  let connected = client;
  t.mock.method(redisService, 'getRedis', () => connected);
  return {
    entries,
    advance: (ms) => { now += ms; },
    disconnect: () => { connected = null; },
    reconnect: () => { connected = client; },
  };
}

const token = 'ab'.repeat(32);
const otherToken = 'cd'.repeat(32);
const session = (id, remainingMs = 60_000) => ({ token, user: { id }, remainingMs });
const unexpectedLoad = () => assert.fail('unexpected MySQL session read');

test('session hits are scoped and token keys contain only a digest', async (t) => {
  const { entries } = fixture(t);
  await readSession('admin', token, () => session('admin'));
  await readSession('miniapp', token, () => session('farmer'));
  assert.deepEqual(await readSession('admin', token.toUpperCase(), unexpectedLoad), { token, user: { id: 'admin' } });
  assert.equal((await readSession('miniapp', token, unexpectedLoad)).user.id, 'farmer');
  for (const [key, value] of entries) {
    assert.doesNotMatch(key, new RegExp(token));
    assert.doesNotMatch(value.value, new RegExp(token));
  }
});

test('eviction deletes every selected token and prevents a racing miss from refilling it', async (t) => {
  fixture(t);
  await readSession('admin', token, () => session('admin'));
  let begin;
  let finish;
  const started = new Promise((resolve) => { begin = resolve; });
  const racing = readSession('admin', otherToken, () => {
    begin();
    return new Promise((resolve) => { finish = resolve; });
  });
  await started;
  await evictSessionCache('admin', [token, otherToken]);
  finish(session('admin'));
  await racing;
  assert.equal(await readSession('admin', token, () => null), null);
  assert.equal(await readSession('admin', otherToken, () => null), null);
});

test('fallback uses MySQL during an outage and a missed eviction cannot outlive the Redis lease', async (t) => {
  const { advance, disconnect, reconnect } = fixture(t);
  await readSession('admin', token, () => session('admin'));
  disconnect();
  await evictSessionCache('admin', [token]);
  assert.equal(await readSession('admin', token, () => null), null);
  advance(1000);
  reconnect();
  assert.equal(await readSession('admin', token, () => null), null);

  await readSession('admin', token, () => session('admin', 50));
  advance(50);
  assert.equal(await readSession('admin', token, () => null), null);
});

test('a slow SQL read cannot start a new cache lease after the original window ends', async (t) => {
  const { advance } = fixture(t);
  await readSession('admin', token, () => {
    advance(1000);
    return session('admin');
  });
  assert.equal(await readSession('admin', token, () => null), null);
});

test('admin login does not create a session if the password changes before issuance', async () => {
  const salt = 'test-salt';
  const password = 'a-test-password';
  const password_hash = `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
  const query = async (sql) => sql.startsWith('SELECT')
    ? [{ id: 'ADM-TEST', status: 'active', password_hash }] : [];
  const runTransaction = (run) => run(async (sql) => {
    assert.match(sql, /FOR UPDATE/);
    return [{ id: 'ADM-TEST', status: 'active', password_hash: 'changed-password-hash' }];
  });
  await assert.rejects(loginAdminUser(query, { username: 'operator', password }, null, undefined, runTransaction), { statusCode: 401 });
});

test('both active SSE streams close when their tokens are revoked in MySQL', async (t) => {
  let valid = true;
  const live = async (_query, tokens) => new Set(valid ? tokens : []);
  const stream = createStreamHandlers({
    sim: { snapshot: () => ({ drones: [] }) },
    requireAdminAuth: async () => ({ token }),
    resolveAuthUser: async () => ({ token: otherToken, user: { id: 'farmer' } }),
    liveAdminSessionTokens: live,
    liveMiniappSessionTokens: live,
  });
  const server = http.createServer((req, res) => req.url === '/admin'
    ? stream.handleAdminStream(req, res) : stream.handleMiniappStream(new URL(req.url, 'http://localhost'), req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    stream.stop();
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  stream.startSseBroadcast();
  const responses = await Promise.all(['/admin', '/miniapp'].map((path) => fetch(base + path, { signal: AbortSignal.timeout(2500) })));
  assert.deepEqual(responses.map((res) => res.status), [200, 200]);
  valid = false;
  const frames = await Promise.all(responses.map((res) => res.text()));
  assert.ok(frames.every((frame) => frame.includes('data: ')));
  assert.equal(stream.getStreamStats().clientCount, 0);
});
