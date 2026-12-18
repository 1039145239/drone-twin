const { test } = require('node:test');
const assert = require('node:assert/strict');

// 会写入一批演示订单，仅在显式指定的隔离服务中运行。
const run = process.env.RUN_OPS_TRANSFER_TESTS === 'true';
test('operations enforce promises, preserve alerts and deduplicate retries', { skip: !run }, async (t) => {
  const base = new URL(process.env.API_BASE_URL);
  assert.equal(base.hostname, '127.0.0.1');
  assert.notEqual(base.port, '5180');
  const login = await fetch(new URL('/api/admin/auth/login', base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'role_b', password: 'demo123' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie } }));
  const c = await fetch(new URL('/api/admin/auth/login', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'role_c', password: 'demo123' }),
  });
  const cCookie = c.headers.get('set-cookie').split(';')[0];
  t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie: cCookie } }));
  const opened = await fetch(new URL('/api/orders/open-pool', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cCookie },
    body: JSON.stringify({ command: 'pool open' }),
  });
  assert.equal(opened.status, 200);
  const cfg = {
    seed: Date.now(),
    day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
    hour: 18,
    threshold: 10,
    cap: 50,
    sourceCap: 50,
    split: [11],
    groups: [[1, 2, 3]],
  };
  const operations = new URL('/api/operations', base);
  async function post(action, patch = {}, status = 200) {
    const res = await fetch(operations, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ action, config: { ...cfg, ...patch } }),
    });
    const data = await res.json();
    assert.equal(res.status, status, action + ' ' + JSON.stringify(data));
    return data;
  }
  await post('prepare', { split: [11, 11] }, 400);
  await post('write', { split: [] }, 400);
  await post('prepare');
  await post('transfer', {}, 409);
  await post('late', {}, 409);
  await post('write');
  await post('transfer', { hour: 12 }, 409);
  await post('late', { groups: [] }, 409);
  for (const action of ['late', 'transfer']) {
    const replies = await Promise.all([post(action), post(action), post(action)]);
    assert.equal(replies.filter((a) => a.duplicate).length, 2, action);
    assert.ok(replies.every((a) => a.ok));
  }
  await post('write', { hour: 22 }, 409);
  await post('prepare', { seed: cfg.seed + 1 });
  const latest = await (await fetch(operations, { headers: { cookie } })).json();
  assert.equal(latest.batch.key, 'B' + cfg.seed);
  assert.equal(latest.batch.orders.length, 29);
  assert.equal(new Set(latest.batch.flights.map((f) => f.task)).size, 28);
  assert.match(latest.alarm, /NY001/);
});
