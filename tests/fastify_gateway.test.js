const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { readEnv } = require('../server/lib/env');
const { postSchemas } = require('../server/routes/schemas');

const BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5180';

async function admin(t) {
  // Existing clients may send JSON with text/plain or use an empty logout request.
  const response = await fetch(`${BASE}/api/admin/auth/login`, {
    method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  assert.equal(response.status, 200);
  await response.json();
  const cookie = response.headers.get('set-cookie').split(';')[0];
  t.after(async () => {
    const logout = await fetch(`${BASE}/api/admin/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    await logout.json();
  });
  return { Cookie: cookie };
}

test('startup configuration validates effective environment fields and keeps the legacy port fallback', () => {
  assert.deepEqual(readEnv({}), { port: 5180, allowedOrigins: [] });
  assert.deepEqual(readEnv({ WEB_PORT: '5190' }), { port: 5190, allowedOrigins: [] });
  assert.deepEqual(readEnv({
    PORT: '5180', WEB_PORT: '5190', REDIS_URL: 'rediss://localhost:6380/1',
    CORS_ALLOWED_ORIGINS: 'https://console.example.test, http://127.0.0.1:5173',
  }), { port: 5180, allowedOrigins: ['https://console.example.test', 'http://127.0.0.1:5173'] });
  assert.throws(() => readEnv({
    NODE_ENV: 'prod', DB_PORT: '65536', LOG_LEVEL: 'verbose', TRUST_PROXY: '1',
    REDIS_URL: 'https://private.invalid', CORS_ALLOWED_ORIGINS: 'https://foo.test/folder',
  }), {
    code: 'INVALID_ENV', fields: 'NODE_ENV, DB_PORT, REDIS_URL, LOG_LEVEL, CORS_ALLOWED_ORIGINS, TRUST_PROXY',
  });
});

test('invalid environment stops the entry point before MySQL without printing configuration values', () => {
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../server/index.js')], {
    env: { ...process.env, PORT: 'private-invalid-config' }, encoding: 'utf8', timeout: 4000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_ENV/);
  assert.match(result.stderr, /\bPORT\b/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-invalid-config|MySQL connected/);
});

test('gateway validates queries after authorization and keeps the first parameter value', async (t) => {
  const query = `${BASE}/api/orders?limit=bad`;
  const anonymous = await fetch(query);
  assert.equal(anonymous.status, 401);
  await anonymous.json();
  const headers = await admin(t);
  const invalid = await fetch(query, { headers });
  assert.equal(invalid.status, 400);
  const failure = await invalid.json();
  assert.equal(failure.code, 'VALIDATION_ERROR');
  assert.equal(failure.field, 'query.limit');
  assert.equal(failure.issues[0].field, failure.field);
  const valid = await fetch(`${BASE}/api/orders?limit=1&limit=bad`, { headers });
  assert.equal(valid.status, 200);
  assert.ok((await valid.json()).orders.length <= 1);
  const missing = await fetch(`${BASE}/api/a/health/`, { headers });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).field, 'params.droneId');
});

test('gateway validates nested bodies and preserves existing flight-control inputs', async (t) => {
  const headers = { ...(await admin(t)), 'Content-Type': 'application/json' };
  const response = await fetch(`${BASE}/api/zones/add`, {
    method: 'POST', headers,
    body: JSON.stringify({ polygon: [{ lon: 106, lat: 31 }, { lon: 'private-invalid-coordinate', lat: 31 }, { lon: 107, lat: 32 }] }),
  });
  assert.equal(response.status, 400);
  assert.ok(response.headers.get('x-request-id'));
  const failure = await response.json();
  assert.equal(failure.code, 'VALIDATION_ERROR');
  assert.equal(failure.field, 'body.polygon.1.lon');
  assert.doesNotMatch(JSON.stringify(failure), /private-invalid-coordinate/);

  const manual = { droneId: 'D01', vx: 1, vz: 2, climb: 3, yawRate: -4, holder: 'B-seat', force: true };
  assert.deepEqual(postSchemas['/api/drone/manual'].parse(manual), manual);
  for (const cmd of ['return', 'land', 'pause', 'resume', 'estop', 'reset', 'reroute']) {
    assert.equal(postSchemas['/api/drone/cmd'].parse({ droneId: 'D01', cmd }).cmd, cmd);
  }
  assert.deepEqual(
    postSchemas['/api/drone/cmd'].parse({ droneId: 'D01', cmd: 'reroute', source: 'B', toPort: 'P05' }),
    { droneId: 'D01', cmd: 'reroute', source: 'B', toPort: 'P05' }
  );
});

test('static serving negotiates compression and preserves validators across encodings', async () => {
  const url = `${BASE}/vendor/three/three.module.js`;
  const compressed = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.match(compressed.headers.get('vary'), /Accept-Encoding/i);
  assert.match(compressed.headers.get('content-type'), /text\/javascript/);
  const gzipText = await compressed.text();

  const plain = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), gzipText);
  const etag = plain.headers.get('etag');
  assert.equal(etag, compressed.headers.get('etag'));
  const cached = await fetch(url, { headers: { 'If-None-Match': etag, 'Accept-Encoding': 'gzip' } });
  assert.equal(cached.status, 304);
  assert.match(cached.headers.get('vary'), /Accept-Encoding/i);
});

test('both authenticated SSE routes flush their initial events without compression', async (t) => {
  const headers = await admin(t);
  const login = await fetch(`${BASE}/api/miniapp/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: 18000006521, password: '123456' }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  assert.ok(token);
  t.after(async () => {
    const response = await fetch(`${BASE}/api/miniapp/auth/logout`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    await response.json();
  });

  const browserHeaders = { Accept: 'text/event-stream', 'Accept-Encoding': 'br, gzip' };
  for (const [route, auth] of [
    ['/api/stream', headers], ['/api/miniapp/stream?token=' + encodeURIComponent(token), {}],
  ]) {
    const response = await fetch(`${BASE}${route}`, { headers: { ...browserHeaders, ...auth }, signal: AbortSignal.timeout(4000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.ok(response.headers.get('x-request-id'));
    const reader = response.body.getReader();
    try {
      const decoder = new TextDecoder();
      let frame = '';
      while (!/data: .*\n\n/.test(frame)) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        frame += decoder.decode(value, { stream: true });
      }
      assert.match(frame, /^retry: 3000\n\n/);
      assert.ok(Array.isArray(JSON.parse(frame.match(/data: (.*)\n\n/)[1]).drones));
    } finally {
      await reader.cancel();
    }
  }
});
