const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');

const refreshModule = import('../src/react/api/aAnalyticsRefresh.mjs');

function report(delivered) {
  return { villageStats: [{ id: 'V02', delivered }] };
}

test('refreshes the village report while visible and catches up when the page returns', async (t) => {
  const { createAAnalyticsRefresh } = await refreshModule;
  const page = new EventTarget();
  page.visibilityState = 'visible';
  let tick;
  globalThis.document = page;
  globalThis.window = {
    setInterval(callback, delay) {
      assert.equal(delay, 2500);
      tick = callback;
      return 1;
    },
    clearInterval(id) {
      assert.equal(id, 1);
      tick = undefined;
    },
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });

  let delivered = 0;
  const fetchReport = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/a/analytics');
    assert.equal(options.cache, 'no-store');
    return Response.json(report(delivered));
  });
  const updates = [];
  const analytics = createAAnalyticsRefresh((data) => updates.push(data));
  await analytics.refresh();
  const stop = analytics.watch();

  delivered = 1;
  analytics.refreshVisible();
  tick();
  await nextTurn();
  assert.equal(fetchReport.mock.callCount(), 2);
  assert.deepEqual(updates, [report(0), report(1)]);

  delivered = 2;
  tick();
  await nextTurn();
  assert.deepEqual(updates.at(-1), report(2));

  page.visibilityState = 'hidden';
  delivered = 3;
  tick();
  assert.equal(fetchReport.mock.callCount(), 3);

  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  await nextTurn();
  assert.deepEqual(updates.at(-1), report(3));

  stop();
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(tick, undefined);
  assert.equal(fetchReport.mock.callCount(), 4);
});

test('a newer refresh wins and leaving A discards an in-flight report', async (t) => {
  const { createAAnalyticsRefresh } = await refreshModule;
  const requests = [];
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((resolve) => {
    requests.push({ signal, resolve });
  }));
  const updates = [];
  const analytics = createAAnalyticsRefresh((data) => updates.push(data));

  const old = analytics.refresh();
  const latest = analytics.refresh();
  assert.equal(requests[0].signal.aborted, true);
  requests[1].resolve(Response.json(report(2)));
  await latest;
  requests[0].resolve(Response.json(report(1)));
  await old;

  const leaving = analytics.refresh();
  analytics.cancel();
  assert.equal(requests[2].signal.aborted, true);
  requests[2].resolve(Response.json(report(3)));
  await leaving;
  assert.deepEqual(updates, [report(2)]);
});
