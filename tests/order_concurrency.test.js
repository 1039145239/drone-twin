const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { pool, query, orderTransaction } = require('../server/db');
const { lockOrderGroups } = require('../server/order_fulfillment');
const { settleOrdersBatch } = require('../server/d_service');
const { refundCancelledMiniappOrder } = require('../server/miniapp_payments');
const sim = require('../server/sim');
const { pendingDispatchStage } = require('../server/sim/state');
const { tryDispatch } = require('../server/sim/dispatch_engine');

after(() => pool.end());

function fixtureId(prefix) {
  return prefix + randomUUID().replaceAll('-', '').slice(0, 10);
}

async function insertOrder(t, { id = fixtureId('O'), status = 'pending', extra = {} } = {}) {
  t.after(async () => {
    await query('DELETE FROM audit_log WHERE target_id=?', [id]);
    await query('DELETE FROM settlement WHERE order_id=?', [id]);
    await query('DELETE FROM dispatch_decision WHERE order_id=?', [id]);
    await query('DELETE FROM task WHERE order_id=?', [id]);
    await query('DELETE FROM delivery_order WHERE id=?', [id]);
  });
  await query(`INSERT INTO delivery_order (id, from_port, to_port, weight_kg, status, extra,
    confirm_status, dispatch_hold, dispatch_mode) VALUES (?, 'P04', 'P05', 20, ?, ?, 'confirmed', 1, 'auto')`,
  [id, status, JSON.stringify(extra)]);
  return { id, status, extra, from_port: 'P04', to_port: 'P05', weight_kg: 20, confirmStatus: 'confirmed', hold: true };
}

async function dispatchFixture(t, { currentTask = null, extra = {} } = {}) {
  const from = { id: 'P04', name: 'A', lat: 31.4645, lon: 106.0133 };
  const to = { id: 'P05', name: 'B', lat: 31.4693, lon: 106.0095 };
  const droneId = fixtureId('D');
  const order = await insertOrder(t, { extra: { source: 'miniapp', payMode: 'credit', serviceType: 'lift', amount: 999999, ...extra } });
  t.after(async () => {
    await query('DELETE FROM event_log WHERE drone_id=?', [droneId]);
    await query('DELETE FROM drone WHERE id=?', [droneId]);
    sim.state.drones.delete(droneId);
    sim.state.profiles.delete(droneId);
    sim.state.orders = [];
  });
  await query("INSERT INTO drone (id, status, home_vertiport, current_task_id) VALUES (?, 'idle', 'P04', ?)", [droneId, currentTask]);
  sim.state.ports.set(from.id, from);
  sim.state.ports.set(to.id, to);
  sim.state.drones.set(droneId, { id: droneId, home: from, phase: 'idle', battery: 100, lat: from.lat, lon: from.lon });
  sim.state.profiles.set(droneId, {
    maxPayloadKg: 50, radiusKm: 5, healthScore: 95, reviewStatus: 'approved',
    serviceTypes: 'lift', weeklySlots: '全周 全天', airspaceZone: '全区适飞走廊',
  });
  sim.state.dispatchCostModel = { perTripCost: 1 };
  sim.state.orders = [order];
  return { order, droneId };
}

test('a batch that overlaps another in reverse order records each receipt and audit once', async (t) => {
  const first = await insertOrder(t, { status: 'delivered' });
  const second = await insertOrder(t, { status: 'delivered' });
  const batchIds = [fixtureId('BAT-'), fixtureId('BAT-')];
  t.after(async () => query('DELETE FROM audit_log WHERE batch_id IN (?, ?)', batchIds));

  const missing = fixtureId('O');
  await assert.rejects(settleOrdersBatch({ query, orderIds: [first.id, missing] }), { statusCode: 404 });
  assert.equal((await query('SELECT id FROM settlement WHERE order_id=?', [first.id])).length, 0);
  const results = await Promise.allSettled([
    settleOrdersBatch({ query, orderIds: [first.id, second.id], batchId: batchIds[0] }),
    settleOrdersBatch({ query, orderIds: [second.id, first.id], batchId: batchIds[1] }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.statusCode, 409);
  const receipts = await query('SELECT order_id, batch_id FROM settlement WHERE order_id IN (?, ?)', [first.id, second.id]);
  const batch = results.find(({ status }) => status === 'fulfilled').value.batchId;
  assert.equal(receipts.length, 2);
  assert.ok(receipts.every((item) => item.batch_id === batch));
  assert.equal((await query('SELECT id FROM audit_log WHERE batch_id IN (?, ?)', batchIds)).length, 1);
});

test('a split committed between membership discovery and locking is detected', async (t) => {
  const primary = await insertOrder(t);
  let discovered = false;
  const extra = { splitGroupId: fixtureId('SP'), originalKg: 40, totalSorties: 2 };

  await assert.rejects(orderTransaction((tx) => lockOrderGroups(async (sql, params) => {
    const result = await tx(sql, params);
    if (!discovered) {
      discovered = true;
      await query('UPDATE delivery_order SET extra=? WHERE id=?', [JSON.stringify({ ...extra, splitIdx: 1 }), primary.id]);
      await insertOrder(t, { id: `${primary.id}-2`, extra: { ...extra, splitIdx: 2 } });
    }
    return result;
  }, [primary.id])), { statusCode: 409 });
});

test('cancelling and dispatching the same order concurrently commit exactly one transition', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const results = await Promise.allSettled([
    sim.cancelOrder(order.id, refundCancelledMiniappOrder), sim.dispatchManual(order.id, droneId),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.statusCode, 409);
  const [stored] = await query('SELECT status FROM delivery_order WHERE id=?', [order.id]);
  const tasks = await query('SELECT id FROM task WHERE order_id=?', [order.id]);
  assert.equal(stored.status, results[0].status === 'fulfilled' ? 'cancelled' : 'assigned');
  assert.equal(tasks.length, stored.status === 'assigned' ? 1 : 0);
});

test('a persisted drone claim unseen by the simulation rolls back dispatch and leaves the order pending', async (t) => {
  const otherTaskId = fixtureId('T');
  const { order, droneId } = await dispatchFixture(t, { currentTask: otherTaskId });
  await assert.rejects(sim.dispatchManual(order.id, droneId), { statusCode: 409, message: /已有新任务/ });
  const [drone] = await query('SELECT current_task_id FROM drone WHERE id=?', [droneId]);
  const [stored] = await query('SELECT status, dispatch_hold FROM delivery_order WHERE id=?', [order.id]);
  assert.equal(drone.current_task_id, otherTaskId);
  assert.deepEqual(stored, { status: 'pending', dispatch_hold: 1 });
  assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);
});

test('business override assigns only the selected loss-making sortie and preserves B preflight', async (t) => {
  const group = { splitGroupId: fixtureId('SP'), originalKg: 40, totalSorties: 2, groupMinSortieAmount: 0, sortieAmount: 0 };
  const { order, droneId } = await dispatchFixture(t, { extra: { ...group, splitIdx: 1 } });
  const sibling = await insertOrder(t, { id: `${order.id}-2`, extra: { ...group, splitIdx: 2 } });
  const { candidates: [candidate] } = await sim.scoreForOrder(order.id, 'confirm_b');
  assert.deepEqual(Object.values(candidate.gates).map(({ ok }) => ok), [true, true, true, true, false]);
  assert.equal(candidate.businessOverrideEligible, true);
  await assert.rejects(sim.dispatchManual(order.id, droneId, 'confirm_b'), { statusCode: 409 });
  await assert.rejects(sim.dispatchManual(order.id, null, 'confirm_b', { businessOverride: true }), { statusCode: 400 });

  const result = await sim.dispatchManual(order.id, droneId, 'confirm_b', { businessOverride: true });
  assert.equal(result.businessOverride, true);
  assert.equal(result.mode, 'confirm_b');
  assert.equal(result.queuedCount, 0);
  assert.equal(order.status, 'awaiting_b');
  const [storedSibling] = await query('SELECT dispatch_hold FROM delivery_order WHERE id=?', [sibling.id]);
  assert.equal(storedSibling.dispatch_hold, 1);
  const [decision] = await query('SELECT reason FROM dispatch_decision WHERE task_id=?', [result.taskId]);
  assert.match(decision.reason, /^经营特批.*毛利/);
});

test('business override in automatic flight mode skips the B handoff', async (t) => {
  const { order, droneId } = await dispatchFixture(t, { extra: { amount: 0 } });
  const result = await sim.dispatchManual(order.id, droneId, 'auto', { businessOverride: true });
  assert.equal(result.businessOverride, true);
  assert.equal(result.mode, 'auto');
  assert.equal(order.status, 'assigned');
  assert.equal(sim.state.drones.get(droneId).phase, 'loading');
  const [stored] = await query('SELECT status, dispatch_mode FROM delivery_order WHERE id=?', [order.id]);
  assert.deepEqual(stored, { status: 'assigned', dispatch_mode: 'auto' });
});

test('business override rejects each failed operating gate even after a green preview', async (t) => {
  const { order, droneId } = await dispatchFixture(t, { extra: { amount: 0 } });
  const drone = sim.state.drones.get(droneId);
  const profile = sim.state.profiles.get(droneId);
  const checks = [
    ['radius', profile, 'radiusKm', 0.1, /超半径/],
    ['payload', profile, 'maxPayloadKg', 10, /超载荷/],
    ['battery', drone, 'battery', 10, /剩余电量不足/],
    ['schedule', sim.state.weatherMeltdown, 'active', true, /气象熔断/],
  ];
  for (const [gate, target, key, value, message] of checks) {
    const { candidates: [before] } = await sim.scoreForOrder(order.id, 'auto');
    assert.equal(before.businessOverrideEligible, true);
    const original = target[key];
    target[key] = value;
    try {
      const { candidates: [after] } = await sim.scoreForOrder(order.id, 'auto');
      assert.equal(after.gates[gate].ok, false);
      assert.equal(after.businessOverrideEligible, false);
      await assert.rejects(sim.dispatchManual(order.id, droneId, 'auto', { businessOverride: true }), { statusCode: 409, message });
    } finally {
      target[key] = original;
    }
  }
  const [stored] = await query('SELECT status, dispatch_hold FROM delivery_order WHERE id=?', [order.id]);
  assert.deepEqual(stored, { status: 'pending', dispatch_hold: 1 });
  assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);
});

test('business override requires a computed loss and rejects healthy margins or missing quotes', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const { candidates: [profitable] } = await sim.scoreForOrder(order.id, 'auto');
  assert.equal(profitable.gates.cost.ok, true);
  assert.equal(profitable.businessOverrideEligible, false);
  await assert.rejects(sim.dispatchManual(order.id, droneId, 'auto', { businessOverride: true }), { statusCode: 409, message: /第五项/ });

  order.extra = { ...order.extra, splitGroupId: fixtureId('SP') };
  await query('UPDATE delivery_order SET extra=? WHERE id=?', [JSON.stringify(order.extra), order.id]);
  const { candidates: [unknown] } = await sim.scoreForOrder(order.id, 'auto');
  assert.equal(unknown.gates.cost.ok, false);
  assert.equal(unknown.businessOverrideEligible, false);
  await assert.rejects(sim.dispatchManual(order.id, droneId, 'auto', { businessOverride: true }), { statusCode: 409, message: /缺少整单报价或架次分摊/ });
  assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);
});

test('automatic matching reports a failed attempt and retries when the order meets the gates', async (t) => {
  const { order, droneId } = await dispatchFixture(t, { extra: { amount: 0 } });
  const lastDispatch = sim.state.lastDispatch;
  t.after(() => { sim.state.lastDispatch = lastDispatch; });
  async function attempt() {
    sim.state.lastDispatch = 0;
    await tryDispatch();
  }

  await attempt();
  assert.equal(pendingDispatchStage(order), '待撮合');
  await sim.releaseOrderHold(order.id, 'auto');
  await attempt();
  assert.equal(pendingDispatchStage(order), '撮合失败 · 综合毛利不达标');
  assert.equal(order.status, 'pending');
  assert.equal(order.hold, false);
  assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);

  order.extra = { ...order.extra, amount: 999999 };
  await query('UPDATE delivery_order SET extra=? WHERE id=?', [JSON.stringify(order.extra), order.id]);
  await attempt();
  assert.equal(order.status, 'assigned');
  assert.equal(order.assignedDrone, droneId);
  assert.equal(sim.state.automaticMatchFailures.has(order), false);
});

test('automatic matching reports an operating blocker ahead of a known loss', async (t) => {
  const { order, droneId } = await dispatchFixture(t, { extra: { amount: 0 } });
  const lastDispatch = sim.state.lastDispatch;
  t.after(() => { sim.state.lastDispatch = lastDispatch; });
  sim.state.drones.get(droneId).battery = 10;
  await sim.releaseOrderHold(order.id, 'auto');
  sim.state.lastDispatch = 0;
  await tryDispatch();

  const { candidates: [candidate] } = await sim.scoreForOrder(order.id, 'auto');
  assert.equal(candidate.gates.cost.ok, false);
  assert.equal(candidate.businessOverrideEligible, false);
  assert.equal(pendingDispatchStage(order), '撮合失败 · 剩余电量不足');
});

test('switching to automatic flight queues confirmed miniapp orders and preserves order gates', async (t) => {
  const configKey = 'dispatch.confirmation';
  const [previous] = await query('SELECT value FROM config WHERE `key`=?', [configKey]);
  const { orders, autoConfirmOrders, defaultDispatchMode } = sim.state;
  t.after(async () => {
    Object.assign(sim.state, { orders, autoConfirmOrders, defaultDispatchMode });
    if (previous) {
      const value = typeof previous.value === 'string' ? previous.value : JSON.stringify(previous.value);
      await query('UPDATE config SET value=? WHERE `key`=?', [value, configKey]);
    } else {
      await query('DELETE FROM config WHERE `key`=?', [configKey]);
    }
  });
  const miniapp = { source: 'miniapp', amount: 0 };
  const confirmed = await insertOrder(t, { extra: miniapp });
  const queued = await insertOrder(t, { extra: miniapp });
  const unconfirmed = await insertOrder(t, { extra: miniapp });
  const unpaid = await insertOrder(t, { extra: { ...miniapp, paymentRequired: true } });
  const demo = await insertOrder(t, { extra: { source: 'c_demo' } });
  const recovery = await insertOrder(t, { extra: miniapp });
  const assigned = await insertOrder(t, { status: 'assigned', extra: miniapp });
  const fixtures = [confirmed, queued, unconfirmed, unpaid, demo, recovery, assigned];
  for (const order of fixtures) order.dispatchMode = 'confirm_b';
  await query(`UPDATE delivery_order SET dispatch_mode='confirm_b' WHERE id IN (${fixtures.map(() => '?').join(',')})`,
    fixtures.map(({ id }) => id));
  queued.hold = false;
  await query('UPDATE delivery_order SET dispatch_hold=0 WHERE id=?', [queued.id]);
  unconfirmed.confirmStatus = 'unconfirmed';
  await query("UPDATE delivery_order SET confirm_status='unconfirmed' WHERE id=?", [unconfirmed.id]);
  await query("INSERT INTO task (id, order_id, drone_id, status) VALUES (?, ?, 'D01', 'aborted')", [fixtureId('T'), recovery.id]);

  Object.assign(sim.state, { orders: fixtures, autoConfirmOrders: true, defaultDispatchMode: 'confirm_b' });
  await sim.setConfirmMode(undefined, 'auto');

  const expected = [['auto', false], ['auto', false], ['confirm_b', true], ['auto', true],
    ['confirm_b', true], ['confirm_b', true], ['confirm_b', true]];
  assert.deepEqual(fixtures.map((order) => [order.dispatchMode, order.hold]), expected);
  const stored = await query(`SELECT id, dispatch_mode, dispatch_hold FROM delivery_order
    WHERE id IN (${fixtures.map(() => '?').join(',')})`, fixtures.map(({ id }) => id));
  const byId = new Map(stored.map((row) => [row.id, [row.dispatch_mode, Boolean(row.dispatch_hold)]]));
  assert.deepEqual(fixtures.map(({ id }) => byId.get(id)), expected);
});
