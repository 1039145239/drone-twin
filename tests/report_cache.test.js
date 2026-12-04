const assert = require('node:assert/strict');
const { test } = require('node:test');
const redisService = require('../server/lib/redis');
const { readReport, invalidateReports } = require('../server/lib/report_cache');

function setup(t) {
  const previous = process.env.REDIS_ENABLED;
  process.env.REDIS_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.REDIS_ENABLED;
    else process.env.REDIS_ENABLED = previous;
  });

  let now = Date.parse('2026-12-05T15:59:50Z');
  t.mock.method(Date, 'now', () => now);
  const entries = new Map();
  const client = {
    get(key) {
      const entry = entries.get(key);
      return entry && entry.expiresAt > now ? entry.value : null;
    },
    async mget(...keys) { return keys.map((key) => this.get(key)); },
    async set(key, value, condition) {
      if (condition === 'NX' && this.get(key) !== null) return null;
      entries.set(key, { value, expiresAt: Infinity });
      return 'OK';
    },
    async eval(_script, keyCount, versionKey, dataKey, version, payload, ttl) {
      assert.equal(keyCount, 2);
      if (this.get(versionKey) !== version) return 0;
      assert.ok(ttl > 0 && ttl <= 5000);
      entries.set(dataKey, { value: payload, expiresAt: now + ttl });
      return 1;
    },
  };
  let activeClient = client;
  t.mock.method(redisService, 'getRedis', () => activeClient);
  return {
    client,
    reconnect: () => { activeClient = client; },
    disconnect: () => { activeClient = null; },
    advance: (ms) => { now += ms; },
  };
}

test('report cache skips Redis when explicitly disabled', async (t) => {
  setup(t);
  process.env.REDIS_ENABLED = 'false';
  t.mock.method(redisService, 'getRedis', () => assert.fail('disabled Redis was accessed'));
  let reads = 0;
  const load = () => ({ read: ++reads });
  assert.deepEqual(await readReport('a-analytics', {}, load), { read: 1 });
  await invalidateReports();
  assert.deepEqual(await readReport('a-analytics', {}, load), { read: 2 });
});

test('reports isolate effective parameters, skip non-finite overrides, and expire in five seconds', async (t) => {
  const { advance } = setup(t);
  let reads = 0;
  const load = () => ({ read: ++reads });
  assert.deepEqual(await readReport('a-analytics', { unitPrice: 300, dailySorties: 8 }, load), { read: 1 });
  assert.deepEqual(await readReport('a-analytics', { dailySorties: 8, unitPrice: 300 }, load), { read: 1 });
  assert.deepEqual(await readReport('a-analytics', { unitPrice: 301, dailySorties: 8 }, load), { read: 2 });
  assert.deepEqual(await readReport('a-analytics', { unitPrice: NaN }, load), { read: 3 });
  assert.deepEqual(await readReport('a-analytics', { unitPrice: NaN }, load), { read: 4 });
  advance(5000);
  assert.deepEqual(await readReport('a-analytics', { unitPrice: 300, dailySorties: 8 }, load), { read: 5 });
});

test('the cache uses a new key after midnight in the reporting time zone', async (t) => {
  const { advance } = setup(t);
  let reads = 0;
  const load = () => ({ read: ++reads });
  advance(9900);
  assert.deepEqual(await readReport('d1-overview', {}, load), { read: 1 });
  advance(200);
  assert.deepEqual(await readReport('d1-overview', {}, load), { read: 2 });
});

test('one invalidation expires all reports and stops an earlier read from repopulating a stale result', async (t) => {
  setup(t);
  const old = () => ({ value: 'old' });
  const fresh = () => ({ value: 'fresh' });
  const mustHit = () => assert.fail('current snapshot was not cached');
  await readReport('d1-overview', {}, old);
  await readReport('d3-reconcile', {}, old);
  await readReport('a-analytics', { unitPrice: 300 }, old);

  let started;
  let finish;
  const began = new Promise((resolve) => { started = resolve; });
  const slow = readReport('a-analytics', {}, () => {
    started();
    return new Promise((resolve) => { finish = resolve; });
  });
  await began;
  await invalidateReports();
  finish(old());
  assert.deepEqual(await slow, old());

  for (const [report, params] of [
    ['d1-overview', {}], ['d3-reconcile', {}], ['a-analytics', {}], ['a-analytics', { unitPrice: 300 }],
  ]) {
    assert.deepEqual(await readReport(report, params, fresh), fresh());
    assert.deepEqual(await readReport(report, params, mustHit), fresh());
  }
});

test('an outage falls back to the source and the first recovered read repairs a missed invalidation', async (t) => {
  const { client, disconnect, reconnect } = setup(t);
  await readReport('d3-reconcile', {}, () => ({ value: 'old' }));
  disconnect();
  await invalidateReports();
  assert.deepEqual(await readReport('d3-reconcile', {}, () => ({ value: 'direct' })), { value: 'direct' });
  reconnect();
  let reads = 0;
  const load = () => ({ read: ++reads });
  assert.deepEqual(await readReport('d3-reconcile', {}, load), { read: 1 });
  assert.deepEqual(await readReport('d3-reconcile', {}, load), { read: 1 });
  t.mock.method(client, 'mget', async () => { throw new Error('Redis read failed'); });
  assert.deepEqual(await readReport('d3-reconcile', {}, load), { read: 2 });
});

test('Redis write errors leave the response intact and a source failure is propagated once', async (t) => {
  const { client } = setup(t);
  t.mock.method(client, 'eval', async () => { throw new Error('Redis write failed'); });
  let reads = 0;
  assert.deepEqual(await readReport('d1-overview', {}, () => ({ read: ++reads })), { read: 1 });
  const error = new Error('database unavailable');
  await assert.rejects(readReport('d1-overview', {}, () => {
    reads++;
    throw error;
  }), (caught) => caught === error);
  assert.equal(reads, 2);
});
