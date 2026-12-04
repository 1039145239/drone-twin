const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { pool, query, orderTransaction } = require('../server/db');
const { lockOrderGroups } = require('../server/order_fulfillment');
const { settleOrdersBatch } = require('../server/d_service');
const { refundCancelledMiniappOrder } = require('../server/miniapp_payments');
const sim = require('../server/sim');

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

async function dispatchFixture(t, currentTask = null) {
  const from = { id: 'P04', name: 'A', lat: 31.4645, lon: 106.0133 };
  const to = { id: 'P05', name: 'B', lat: 31.4693, lon: 106.0095 };
  const droneId = fixtureId('D');
  const order = await insertOrder(t, { extra: { source: 'miniapp', payMode: 'credit', serviceType: 'lift', amount: 999999 } });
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
    maxPayloadKg: 50, radiusKm: 5, reviewStatus: 'approved', serviceTypes: 'lift', weeklySlots: '全周 全天', airspaceZone: '全区适飞走廊',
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
  const { order, droneId } = await dispatchFixture(t, otherTaskId);
  await assert.rejects(sim.dispatchManual(order.id, droneId), { statusCode: 409, message: /已有新任务/ });
  const [drone] = await query('SELECT current_task_id FROM drone WHERE id=?', [droneId]);
  const [stored] = await query('SELECT status, dispatch_hold FROM delivery_order WHERE id=?', [order.id]);
  assert.equal(drone.current_task_id, otherTaskId);
  assert.deepEqual(stored, { status: 'pending', dispatch_hold: 1 });
  assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);
});
