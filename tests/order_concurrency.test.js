const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { pool, query, orderTransaction } = require('../server/db');
const { lockOrderGroups } = require('../server/order_fulfillment');
const { settleOrdersBatch } = require('../server/d_service');
const { refundCancelledMiniappOrder } = require('../server/miniapp_payments');
const sim = require('../server/sim');
const { MAX_FLYING, pendingDispatchStage } = require('../server/sim/state');
const { tryDispatch } = require('../server/sim/dispatch_engine');
const { checkOperationalTimers, step } = require('../server/sim/physics_loop');

after(() => pool.end());

test('orders created in a single millisecond keep unique IDs and active transfers survive pool trimming', t => {
  const { nextOrderId, addPoolOrders } = require('../server/sim/state');
  const original = sim.state.orders;
  t.after(() => { sim.state.orders = original; });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ids = Array.from({ length: 100 }, () => nextOrderId());
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => /^O\d+$/.test(id) && (id + '-8').length <= 24));
  const active = { id: ids[0], status: 'land_transfer' };
  sim.state.orders = [active];
  addPoolOrders(...ids.slice(1).map(id => ({ id, status: 'pending' })));
  assert.equal(sim.state.orders.length, ids.length);
  assert.ok(sim.state.orders.includes(active));
});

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
  sim.state.drones.set(droneId, {
    id: droneId, home: from, parkPort: from, phase: 'idle', battery: 100,
    lat: from.lat, lon: from.lon, alt: 0, heading: 0, cumDistM: 0,
  });
  sim.state.profiles.set(droneId, {
    droneId, model: 'DJI T100S', maxPayloadKg: 50, radiusKm: 5, healthScore: 95, reviewStatus: 'approved',
    serviceTypes: 'lift', weeklySlots: '全周 全天', airspaceZone: '全区适飞走廊', unitCost: 32,
  });
  sim.state.dispatchCostModel = { perTripCost: 904.57 };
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

test('C-role Gate 5 uses real 4-item workload cost sum and allows business override only when gates 1-4 pass', async (t) => {
  const { order, droneId: t100Id } = await dispatchFixture(t, { extra: { amount: 80 } });
  const fc30Id = fixtureId('D');
  const from = sim.state.ports.get('P04');
  const prevOrderId = fixtureId('O');
  const prevTaskId = fixtureId('T');
  t.after(async () => {
    await query('DELETE FROM task WHERE id=?', [prevTaskId]);
    await query('DELETE FROM delivery_order WHERE id=?', [prevOrderId]);
    await query('DELETE FROM event_log WHERE drone_id=?', [fc30Id]);
    await query('DELETE FROM drone WHERE id=?', [fc30Id]);
    sim.state.drones.delete(fc30Id);
    sim.state.profiles.delete(fc30Id);
    sim.state.droneYearSorties.delete(t100Id);
    sim.state.droneYearSorties.delete(fc30Id);
  });
  await query("INSERT INTO drone (id, status, home_vertiport) VALUES (?, 'idle', 'P04')", [fc30Id]);
  sim.state.drones.set(fc30Id, { id: fc30Id, home: from, parkPort: from, phase: 'idle', battery: 100, lat: from.lat, lon: from.lon, alt: 0 });
  sim.state.profiles.set(fc30Id, {
    droneId: fc30Id, model: 'DJI FlyCart 30', maxPayloadKg: 30, radiusKm: 5, healthScore: 95, reviewStatus: 'approved',
    serviceTypes: 'lift', weeklySlots: '全周 全天', airspaceZone: '全区适飞走廊', unitCost: 1,
  });

  // C-role Gate 5 uses real 4-item workload cost sum (电费+飞手+装卸+电池, each 20~40 -> total 80~160, varies by model/workload)
  // Order quote ¥80 < unit_cost -> Gate 5 fails, businessOverrideEligible is true when gates 1-4 pass
  const { candidates } = await sim.scoreForOrder(order.id, 'auto');
  const t100 = candidates.find((c) => c.drone === t100Id);
  const fc30 = candidates.find((c) => c.drone === fc30Id);
  assert.ok(t100.unit_cost > 80 && t100.unit_cost <= 160, `unexpected t100 unit_cost: ${t100.unit_cost}`);
  assert.ok(fc30.unit_cost > t100.unit_cost && fc30.unit_cost <= 160, `expected FlyCart 30 cost (${fc30.unit_cost}) > T100S (${t100.unit_cost})`);
  assert.equal(t100.est_margin, Number((80 - t100.unit_cost).toFixed(2)));
  assert.equal(t100.gates.cost.ok, false);
  assert.equal(t100.businessOverrideEligible, true);
  assert.equal(fc30.gates.cost.ok, false);
  assert.equal(fc30.businessOverrideEligible, true);

  // Completing 1 real sortie this year increments year_sorties while Gate 5 uses same workload cost
  await query(
    "INSERT INTO delivery_order (id, from_port, to_port, weight_kg, status, confirm_status, dispatch_hold, dispatch_mode) VALUES (?, 'P04', 'P05', 20, 'delivered', 'confirmed', 0, 'auto')",
    [prevOrderId]
  );
  await query(
    "INSERT INTO task (id, order_id, drone_id, status, actual_arrive) VALUES (?, ?, ?, 'arrived', NOW())",
    [prevTaskId, prevOrderId, t100Id]
  );
  const { candidates: afterOne } = await sim.scoreForOrder(order.id, 'auto');
  assert.equal(afterOne.find((c) => c.drone === t100Id).unit_cost, t100.unit_cost);
  assert.equal(afterOne.find((c) => c.drone === t100Id).year_sorties >= 1, true);

  // Normal dispatch rejects margin failure
  await assert.rejects(sim.dispatchManual(order.id, t100Id, 'auto'), { statusCode: 409, message: /综合毛利不达标/ });

  // Business override MUST reject when any operational gate (1-4) fails
  sim.state.drones.get(fc30Id).battery = 10;
  await assert.rejects(
    sim.dispatchManual(order.id, fc30Id, 'auto', { businessOverride: true }),
    { statusCode: 409, message: /剩余电量不足/ }
  );

  // Business override succeeds when gates 1-4 pass and only gate 5 fails
  const overridden = await sim.dispatchManual(order.id, t100Id, 'auto', { businessOverride: true });
  assert.equal(overridden.drone, t100Id);
  assert.equal(overridden.businessOverride, true);
  assert.equal(order.status, 'assigned');
  const [decision] = await query('SELECT reason FROM dispatch_decision WHERE order_id=? ORDER BY id DESC LIMIT 1', [order.id]);
  assert.match(decision.reason, /经营特批/);
  const { getFullAnalytics } = require('../server/analytics');
  const report = await getFullAnalytics({ query, simState: sim.state });
  const row = report.extendedInsights.taskCostBatches.find(b => b.batchId === order.id);
  assert.equal(row.totalTaskCost, t100.unit_cost);
  assert.equal(row.margin, t100.est_margin);
  assert.equal(row.totalTaskCost, Number((row.durationCost + row.batteryWearCost + row.manualCost + row.maintFreqCost).toFixed(1)));
});

test('auto dispatch requires no manual launch command despite the D gate', async t => {
  const { order, droneId } = await dispatchFixture(t);
  const d = sim.state.drones.get(droneId);
  const saved = sim.state.fleetPolicy.manualTakeoffGate;
  t.after(() => { sim.state.fleetPolicy.manualTakeoffGate = saved; });
  sim.state.fleetPolicy.manualTakeoffGate = true;
  await sim.dispatchManual(order.id, droneId, 'auto');
  step(d, 5);
  assert.equal(d.phase, 'takeoff');
  step(d, 6);
  assert.equal(order.status, 'in_flight');
  assert.equal(d.phase, 'enroute');
});

test('a drone waiting for B takeoff release stays assigned and visible until it is released', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const lastOrphanCheck = sim.state._lastOrphanCheck;
  t.after(() => { sim.state._lastOrphanCheck = lastOrphanCheck; });
  sim.state._lastOrphanCheck = 0;

  const { taskId } = await sim.dispatchManual(order.id, droneId, 'confirm_b');
  await sim.confirmByB(order.id, 'B', taskId);
  step(drone, 4);
  assert.equal(drone.phase, 'awaiting_takeoff');

  const now = Date.now();
  checkOperationalTimers(now);
  checkOperationalTimers(now + 5000);
  checkOperationalTimers(now + 10000);
  const [storedOrder] = await query('SELECT status FROM delivery_order WHERE id=?', [order.id]);
  assert.equal(order.status, 'assigned');
  assert.equal(storedOrder.status, 'assigned');
  assert.equal(drone.taskId, taskId);
  const reported = sim.snapshot().drones.find((d) => d.id === droneId);
  assert.equal(reported.status, 'awaiting_takeoff');
  assert.equal(reported.orderId, order.id);

  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 6);
  assert.equal(drone.phase, 'enroute');
  assert.equal(order.status, 'in_flight');
});

test('a drone waits for cargo release at the pickup site and reports its return gate after delivery', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const pickup = sim.state.ports.get(order.from_port);
  const away = sim.state.ports.get(order.to_port);
  Object.assign(drone, { parkPort: away, lat: away.lat, lon: away.lon });

  const { taskId } = await sim.dispatchManual(order.id, droneId, 'confirm_b');
  await sim.confirmByB(order.id, 'B', taskId);
  step(drone, 4);
  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 6);
  assert.equal(drone.stage, 'to_pickup');
  for (let i = 0; i < 240 && drone.phase === 'enroute'; i++) step(drone, 1);
  assert.equal(drone.phase, 'loading');
  step(drone, 3);
  step(drone, 1);
  step(drone, 1);

  const waiting = sim.snapshot().drones.find((d) => d.id === droneId);
  assert.equal(waiting.status, 'awaiting_takeoff');
  assert.equal(waiting.locationName, pickup.name);
  assert.equal(waiting.lat, pickup.lat);
  assert.equal(waiting.lon, pickup.lon);

  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 6);
  assert.equal(drone.stage, 'to_dest');
  assert.deepEqual(drone.from, { lat: pickup.lat, lon: pickup.lon });
  for (let i = 0; i < 240 && drone.phase === 'enroute' && drone.prog < 1; i++) step(drone, 1);
  for (let i = 0; i < 40 && order.status !== 'delivered'; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(order.status, 'delivered');
  step(drone, 6);
  assert.equal(drone.phase, 'landing');
  step(drone, drone.landingDur);
  assert.equal(sim.snapshot().drones.find((d) => d.id === droneId).status, 'awaiting_return');
  await sim.droneCommand(droneId, 'standby_here', { source: 'B' });
  assert.equal(drone.phase, 'idle');
});

test('weather grounding cancels a pending takeoff and releases its task and drone claim', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const previousWeather = sim.state.weatherMeltdown;
  const previousGate = sim.state.fleetPolicy.manualTakeoffGate;
  t.after(() => {
    sim.state.weatherMeltdown = previousWeather;
    sim.state.fleetPolicy.manualTakeoffGate = previousGate;
  });
  sim.state.weatherMeltdown = { ...previousWeather, active: false, landBatches: [] };
  sim.state.fleetPolicy.manualTakeoffGate = true;

  const { taskId } = await sim.dispatchManual(order.id, droneId, 'confirm_b');
  await sim.confirmByB(order.id, 'B', taskId);
  step(drone, 4);
  assert.equal(drone.phase, 'awaiting_takeoff');

  const scale = sim.state.timeScale;
  t.after(() => sim.setTimeScale(scale));
  sim.setTimeScale(1);
  const grounding = sim.setWeatherMeltdown(true);
  sim.setFleetPolicy({ manualTakeoffGate: false });
  await assert.rejects(sim.droneCommand(droneId, 'takeoff', { source: 'B' }), { statusCode: 409, message: /气象熔断/ });
  assert.equal((await grounding).timeScale, 3);
  assert.throws(() => sim.manualControl(droneId, { on: true }), { statusCode: 409, message: /气象熔断/ });
  step(drone, 6);
  assert.equal(drone.phase, 'idle');
  assert.equal(drone.alt, 0);
  assert.equal(drone.orderId, null);
  assert.equal(drone.taskId, null);
  assert.equal(order.status, 'weather_postponed');
  assert.equal(order.assignedDrone, null);

  const [stored] = await query(`SELECT o.status AS orderStatus, o.extra AS orderExtra, t.status AS taskStatus, d.current_task_id AS currentTaskId
    FROM task t JOIN delivery_order o ON o.id=t.order_id JOIN drone d ON d.id=t.drone_id WHERE t.id=?`, [taskId]);
  assert.deepEqual(
    { orderStatus: stored.orderStatus, taskStatus: stored.taskStatus, currentTaskId: stored.currentTaskId },
    { orderStatus: 'pending', taskStatus: 'aborted', currentTaskId: null }
  );
  const storedExtra = typeof stored.orderExtra === 'string' ? JSON.parse(stored.orderExtra) : stored.orderExtra;
  assert.equal(storedExtra?.landTransfer, undefined);
});

test('weather recall sends a paused airborne drone home without restarting its delivery', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const previousWeather = sim.state.weatherMeltdown;
  t.after(() => { sim.state.weatherMeltdown = previousWeather; });
  sim.state.weatherMeltdown = { ...previousWeather, active: false, landBatches: [] };

  await sim.dispatchManual(order.id, droneId, 'auto');
  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 2);
  assert.ok(drone.alt > 2);
  await sim.fleetBatchCommand('pause_all');

  const scale = sim.state.timeScale;
  t.after(() => sim.setTimeScale(scale));
  sim.setTimeScale(2);
  await sim.setWeatherMeltdown(true);
  assert.equal(sim.state.timeScale, 3);
  assert.equal(drone.phase, 'returning');
  assert.equal(drone.paused, false);
  assert.equal(drone.toId, drone.home.id);
  assert.equal(drone.orderId, null);
  step(drone, 1);
  assert.equal(order.status, 'weather_postponed');
});

test('fleet pause holds takeoff altitude and the countdown until resume', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  await sim.dispatchManual(order.id, droneId, 'auto');
  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 1);
  const { alt, timer } = drone;
  assert.ok(alt > 0);

  const paused = await sim.fleetBatchCommand('pause_all');
  assert.deepEqual(paused.affected, [droneId]);
  for (let i = 0; i < 6; i++) step(drone, 1);
  assert.equal(drone.phase, 'takeoff');
  assert.equal(drone.alt, alt);
  assert.equal(drone.timer, timer);
  assert.equal(drone.vz, 0);
  assert.equal(drone.speedCur, 0);
  assert.equal(order.status, 'assigned');

  await sim.fleetBatchCommand('resume_all');
  step(drone, 1);
  assert.ok(drone.alt > alt);
  step(drone, timer);
  assert.equal(drone.phase, 'enroute');
  assert.equal(order.status, 'in_flight');
});

test('fleet and individual resume skip a fault-frozen delivery while its recovery return remains available', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const healthyId = fixtureId('D');
  const incidents = sim.state.faultIncidents;
  sim.state.faultIncidents = [];
  sim.state.drones.set(healthyId, { ...drone, id: healthyId, phase: 'enroute', paused: true });
  t.after(async () => {
    sim.state.faultIncidents = incidents;
    sim.state.drones.delete(healthyId);
    await query('DELETE FROM event_log WHERE drone_id=?', [healthyId]);
  });

  await sim.dispatchManual(order.id, droneId, 'auto');
  await sim.droneCommand(droneId, 'takeoff', { source: 'B' });
  step(drone, 6);
  const { incident } = await sim.injectFault(droneId);
  await sim.handleFaultCAction(incident.id);
  const progress = drone.prog;

  const resumed = await sim.fleetBatchCommand('resume_all');
  assert.deepEqual(resumed.affected, [healthyId]);
  assert.equal(sim.state.drones.get(healthyId).paused, false);
  await assert.rejects(sim.droneCommand(droneId, 'resume', { source: 'B' }), { statusCode: 409 });
  step(drone, 2);
  assert.equal(drone.paused, true);
  assert.equal(drone.prog, progress);
  assert.equal(order.status, 'pending');
  assert.equal(order.hold, true);
  assert.equal(order.extra.replacementFor, droneId);
  assert.equal(drone.orderId, null);

  await sim.handleFaultBAction(incident.id, 'rtb');
  await sim.droneCommand(droneId, 'pause', { source: 'B' });
  await sim.droneCommand(droneId, 'resume', { source: 'B' });
  assert.equal(drone.phase, 'returning');
  assert.equal(drone.paused, false);
});

test('delivered drone stays on-site when battery >= 35% and returns home to charge when battery < 35%', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const dest = sim.state.ports.get('P05');
  const home = drone.homePort || sim.state.ports.get('P04');
  const prevManualGate = sim.state.fleetPolicy.manualTakeoffGate;

  try {
    // 1) When manualTakeoffGate is enabled (v0.8.0 default), landing transitions to awaiting_return for B-role release
    sim.state.fleetPolicy.manualTakeoffGate = true;
    Object.assign(drone, { phase: 'delivering', timer: 0.05, alt: 12, battery: 82, lat: dest.lat, lon: dest.lon, toId: dest.id, orderId: order.id });
    step(drone, 0.1);
    assert.equal(drone.phase, 'landing');
    drone.timer = 0.05;
    step(drone, 0.1);
    assert.equal(drone.phase, 'awaiting_return');

    // 2) When manualTakeoffGate is disabled, high battery (>= 35%) lands on-site at P05 and stays idle
    sim.state.fleetPolicy.manualTakeoffGate = false;
    Object.assign(drone, { phase: 'delivering', timer: 0.05, alt: 12, battery: 82, lat: dest.lat, lon: dest.lon, toId: dest.id, orderId: order.id });
    step(drone, 0.1);
    assert.equal(drone.phase, 'landing');
    assert.equal(drone.parkPort.id, dest.id);
    drone.timer = 0.05;
    step(drone, 0.1);
    assert.equal(drone.phase, 'idle');
    assert.equal(drone.parkPort.id, dest.id);
    assert.equal(drone.lat, dest.lat);
    assert.equal(drone.lon, dest.lon);

    // 3) Low battery (< 35%): auto-returns to home base
    Object.assign(drone, { phase: 'delivering', timer: 0.05, alt: 12, battery: 28, lat: dest.lat, lon: dest.lon, toId: dest.id, orderId: order.id });
    step(drone, 0.1);
    assert.equal(drone.phase, 'returning');
    assert.equal(drone.toId, home.id);
    assert.equal(drone.parkPort.id, home.id);
  } finally {
    sim.state.fleetPolicy.manualTakeoffGate = prevManualGate;
  }
});

test('manual flight auto-loads at pickup and auto-delivers with receipt and auto-release at destination', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const pickup = sim.state.ports.get('P04');
  const dest = sim.state.ports.get('P05');
  const dispatched = await sim.dispatchManual(order.id, droneId, 'confirm_b');
  await sim.confirmByB(order.id, 'B', dispatched.taskId);

  const drone = sim.state.drones.get(droneId);
  Object.assign(drone, {
    phase: 'manual',
    manual: true,
    manualHolder: 'B-test',
    stage: 'to_pickup',
    payloadLoaded: false,
    battery: 88,
    lat: pickup.lat,
    lon: pickup.lon,
    alt: 10,
    lastCmd: Date.now(),
  });

  // 1) Reach pickup within 28m and <= 18m alt -> auto-load and switch to to_dest
  step(drone, 0.1);
  assert.equal(drone.payloadLoaded, true);
  assert.equal(drone.stage, 'to_dest');
  assert.equal(drone.toId, dest.id);

  // 2) Fly to destination within 28m and <= 15m alt -> auto-deliver, record receipt, auto-release manual control
  drone.lat = dest.lat;
  drone.lon = dest.lon;
  drone.alt = 8;
  step(drone, 0.1);
  for (let i = 0; i < 40 && order.status !== 'delivered'; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.equal(order.status, 'delivered');
  assert.equal(drone.manual, false);
  assert.equal(drone.manualHolder, null);
  assert.equal(drone.phase, 'landing');
  assert.equal(drone.parkPort.id, dest.id);

  const [storedOrder] = await query('SELECT status FROM delivery_order WHERE id=?', [order.id]);
  const [storedTask] = await query('SELECT status, actual_arrive FROM task WHERE id=?', [dispatched.taskId]);
  assert.equal(storedOrder.status, 'delivered');
  assert.equal(storedTask.status, 'arrived');
  assert.ok(storedTask.actual_arrive);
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

test('drones parked after delivery do not consume the automatic dispatch flight limit', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const idle = sim.state.drones.get(droneId);
  const lastDispatch = sim.state.lastDispatch;
  const arrivals = Array.from({ length: MAX_FLYING }, () => {
    const drone = { ...idle, id: fixtureId('D'), phase: 'returning' };
    sim.state.drones.set(drone.id, drone);
    return drone;
  });
  t.after(() => {
    for (const drone of arrivals) sim.state.drones.delete(drone.id);
    sim.state.lastDispatch = lastDispatch;
  });

  await sim.releaseOrderHold(order.id, 'auto');
  sim.state.lastDispatch = 0;
  await tryDispatch();
  assert.equal(order.status, 'pending');

  for (const drone of arrivals) drone.phase = 'awaiting_return';
  sim.state.lastDispatch = 0;
  await tryDispatch();
  assert.equal(order.status, 'assigned');
  assert.equal(order.assignedDrone, droneId);
  assert.ok(arrivals.every((drone) => drone.phase === 'awaiting_return'));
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

test('overweight split preview and confirm support custom batch counts with payload floor validation', async (t) => {
  const { order } = await dispatchFixture(t, { extra: { source: 'c_demo' } });
  const from = sim.state.ports.get(order.from_port);
  order.weight_kg = 110;
  order.dispatchMode = 'auto';
  await query('UPDATE delivery_order SET weight_kg=110 WHERE id=?', [order.id]);
  const childIds = [];
  const extraIds = [fixtureId('S1'), fixtureId('S2'), fixtureId('S3')];
  t.after(async () => {
    for (const id of extraIds) {
      sim.state.drones.delete(id);
      sim.state.profiles.delete(id);
    }
    sim.state.orders = sim.state.orders.filter((o) => !o.id.startsWith(`${order.id}-`));
    if (childIds.length) {
      await query(`DELETE FROM delivery_order WHERE id IN (${childIds.map(() => '?').join(',')})`, childIds);
    }
  });
  for (const id of extraIds) {
    sim.state.drones.set(id, { id, home: from, parkPort: from, phase: 'idle', battery: 96, lat: from.lat, lon: from.lon, alt: 0 });
    sim.state.profiles.set(id, {
      droneId: id,
      model: 'DJI T100S',
      maxPayloadKg: 50,
      radiusKm: 12,
      healthScore: 95,
      reviewStatus: 'approved',
      serviceTypes: 'lift',
      weeklySlots: '全周 全天',
      airspaceZone: '全区适飞走廊',
      unitCost: 28,
    });
  }

  // 110kg / 50kg cap requires at least 3 batches; requesting 2 batches must be rejected
  await assert.rejects(sim.previewSplitOrder(order.id, 2), { statusCode: 409, message: /至少需拆为 3 批次/ });

  // Requesting 4 batches explicitly returns 4 balanced sorties summing to 110kg
  const preview = await sim.previewSplitOrder(order.id, 4);
  assert.equal(preview.ok, true);
  assert.equal(preview.plan.requestedBatches, 4);
  assert.equal(preview.plan.sorties, 4);
  assert.equal(preview.plan.weights.length, 4);
  assert.equal(Number(preview.plan.weights.reduce((s, w) => s + w, 0).toFixed(2)), 110);

  // Confirming split with batches=4 creates 4 sub-orders (primary + 3 children) in MySQL
  const confirmed = await sim.confirmSplitOrder(order.id, 4);
  childIds.push(...sim.state.orders.filter(o => o.id.startsWith(order.id + '-')).map(o => o.id));
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.sorties, 4);
  const rows = await query('SELECT id, weight_kg FROM delivery_order WHERE id=? OR id LIKE ?', [order.id, `${order.id}-%`]);
  assert.equal(rows.length, 4);
  assert.equal(Number(rows.reduce((s, r) => s + Number(r.weight_kg), 0).toFixed(2)), 110);
});

test('compliance gate blocks non-agri cargo and uncertified/unregistered drones without allowing business override', async (t) => {
  const { order: illegalOrder, droneId } = await dispatchFixture(t, {
    extra: { source: 'c_demo', serviceType: 'lift', cargoName: '商业建筑砂石', purposeBlocked: true, amount: 50 },
  });
  const scoredIllegal = await sim.scoreForOrder(illegalOrder.id, 'auto');
  assert.equal(scoredIllegal.complianceSummary.purpose.ok, false);
  assert.deepEqual(scoredIllegal.candidates, []);
  assert.equal(scoredIllegal.complianceSummary.ok, false);
  assert.match(scoredIllegal.complianceSummary.purpose.reason, /用途不合规/);
  await assert.rejects(
    sim.dispatchManual(illegalOrder.id, droneId, 'auto', { businessOverride: true }),
    { statusCode: 409, message: /用途不合规/ }
  );

  // Valid downlink parcel with uncertified/unregistered drone must be blocked at realname gate
  const { order: parcelOrder, droneId: d2 } = await dispatchFixture(t, {
    extra: { source: 'miniapp', serviceType: 'downlink', cargoName: '急需药品', crop: '急需药品', amount: 19 },
  });
  sim.state.profiles.get(d2).uomRegistered = false;
  sim.state.profiles.get(d2).pilotCertified = false;
  sim.state.profiles.get(d2).serviceTypes = 'lift,spray,spread,patrol,downlink';

  const onlyOther = sim.state.profiles.get(droneId);
  const registered = onlyOther.uomRegistered;
  onlyOther.uomRegistered = false;
  const blocked = await sim.scoreForOrder(parcelOrder.id, 'auto', 'match');
  assert.equal(blocked.complianceSummary.ok, false);
  assert.deepEqual(blocked.candidates, []);
  onlyOther.uomRegistered = registered;

  const scoredUnreg = await sim.scoreForOrder(parcelOrder.id, 'auto');
  const candUnreg = scoredUnreg.candidates.find((c) => c.drone === d2);
  assert.equal(candUnreg.compliance.ok, false);
  assert.equal(candUnreg.compliance.realname.ok, false);
  assert.equal(candUnreg.businessOverrideEligible, false);
  assert.match(candUnreg.reject, /UOM/);

  // Once UOM & pilot cert are completed, downlink parcel passes compliance gate with return piggyback highlight
  sim.state.profiles.get(d2).uomRegistered = true;
  sim.state.profiles.get(d2).pilotCertified = true;
  const scoredOk = await sim.scoreForOrder(parcelOrder.id, 'auto');
  const candOk = scoredOk.candidates.find((c) => c.drone === d2);
  assert.equal(candOk.compliance.ok, true);
  assert.equal(candOk.is_downlink_piggyback, true);
  assert.match(candOk.algo_highlight, /回程顺路搭载/);

  // Returning drone must report non-zero legDistM and legEtaSec for Role B ETA HUD
  const retDrone = sim.state.drones.get(d2);
  const toPort = sim.state.ports.get(parcelOrder.to_port);
  retDrone.phase = 'returning';
  retDrone.lat = toPort.lat;
  retDrone.lon = toPort.lon;
  retDrone.toId = retDrone.home.id;
  const retSnap = sim.snapshot().drones.find((d) => d.id === d2);
  assert.ok(retSnap.legDistM > 0);
  assert.ok(retSnap.legEtaSec > 0);

  // Overweight non-agri order must be rejected by split optimizer compliance gate
  illegalOrder.weight_kg = 90;
  sim.state.orders.push(illegalOrder);
  await assert.rejects(sim.previewSplitOrder(illegalOrder.id, 2), { statusCode: 409, message: /用途不合规/ });
});

test('拼载先复核档期，三单只装载一次并逐站签收，不被脱管恢复重派',async t=>{
  const {computeMergeSuggestions,executeMergedDispatch}=require('../server/sim/merge_engine')
  const {drainDatabase}=require('../server/db')
  const {order,droneId}=await dispatchFixture(t)
  const d=sim.state.drones.get(droneId)
  const profile=sim.state.profiles.get(droneId)
  const policy=sim.state.fleetPolicy.manualTakeoffGate
  sim.state.fleetPolicy.manualTakeoffGate=false
  t.after(()=>{sim.state.fleetPolicy.manualTakeoffGate=policy})
  for(let i=0;i<3;i++){
    const o=i?await insertOrder(t,{extra:{serviceType:'lift',cargoName:'农产品'}}):order
    if(i)sim.state.orders.push(o)
    o.to_port='P0'+(5+i)
    sim.state.ports.set(o.to_port,{id:o.to_port,name:o.to_port,lat:31.466+i*0.001,lon:106.012})
    o.weight_kg=10
    await query('UPDATE delivery_order SET to_port=?,weight_kg=10 WHERE id=?',[o.to_port,o.id])
  }
  const pick=()=>computeMergeSuggestions().suggestions.find(s=>s.additionalOrders.length)
  const s=pick()
  assert(s?.canMerge)
  const args={pairKey:s.pairKey,primaryOrderId:s.primaryOrder.id,secondaryOrderId:s.secondaryOrder.id,droneId,mergeType:s.mergeType,mode:'auto'}
  const slot=profile.weeklySlots
  profile.weeklySlots='停用'
  assert.equal(computeMergeSuggestions().suggestions[0].checks.schedule.ok,false)
  await assert.rejects(executeMergedDispatch(args))
  assert(sim.state.orders.every(o=>o.status==='pending'))
  profile.weeklySlots=slot
  await executeMergedDispatch(args)
  assert.equal(d.loadedStops.length,2)
  const seen=new Set()
  const start=Date.now()
  for(let i=0;i<4000;i++){
    step(d,.25)
    if(d._recordingArrival) await drainDatabase()
    if(i%24===0)checkOperationalTimers(start+i*250)
    if(d.phase==='enroute'){
      assert.equal(d.stage,'to_dest')
      assert(d.payloadLoaded)
      seen.add(d.toId)
    }
    if(d.phase==='idle')break
  }
  await drainDatabase()
  assert.equal(seen.size,3)
  assert(sim.state.orders.every(o=>o.status==='delivered'))
  const counts=await require('../server/model_costs').loadYearSortiesByDrone(query)
  assert.equal(counts.get(droneId),1)
  assert.equal((await query("SELECT id FROM task WHERE drone_id=? AND status='done'",[droneId])).length,3)
})

test('same-destination lift and downlink both deliver in auto mode with manual release enabled', async t => {
  const { computeMergeSuggestions, executeMergedDispatch } = require('../server/sim/merge_engine');
  const { drainDatabase } = require('../server/db');
  const { order, droneId } = await dispatchFixture(t, { extra: { batch: 'paired', cargoName: '柑橘农产品' } });
  const parcel = await insertOrder(t, { extra: { batch: 'paired', serviceType: 'downlink', cargoName: '种子' } });
  order.weight_kg = 24;
  parcel.weight_kg = 6;
  await query("UPDATE delivery_order SET weight_kg=IF(id=?,24,6) WHERE id IN (?,?)", [order.id, order.id, parcel.id]);
  sim.state.orders.push(parcel);
  const d = sim.state.drones.get(droneId);
  const previous = sim.state.fleetPolicy.manualTakeoffGate;
  t.after(() => { sim.state.fleetPolicy.manualTakeoffGate = previous; });
  sim.state.fleetPolicy.manualTakeoffGate = true;
  const pair = computeMergeSuggestions().suggestions.find(s => s.canMerge && s.primaryOrder.id === order.id);
  assert.ok(pair, 'the generated pair should support a shared flight');
  await executeMergedDispatch({ ...pair, primaryOrderId: order.id, secondaryOrderId: parcel.id, mode: 'auto' });
  for (let i = 0; i < 4000 && d.phase !== 'idle'; ++i) {
    step(d, 0.25);
    if (d._recordingArrival) await d._recordingArrival;
    assert.ok(!['awaiting_b', 'awaiting_takeoff', 'awaiting_return'].includes(d.phase));
  }
  await drainDatabase();
  assert.equal(d.phase, 'idle');
  assert.equal(order.status, 'delivered');
  assert.equal(parcel.status, 'delivered');
  const tasks = await query("SELECT order_id FROM task WHERE drone_id=? AND status='done'", [droneId]);
  assert.equal(tasks.length, 2);
});

test('patrol drill enforces the 10 km requirement even for nearby destinations', async t => {
  const { order, droneId } = await dispatchFixture(t, {
    extra: { source: 'c_demo', serviceType: 'patrol', operationRadiusKm: 10, cargoName: '果园病虫害巡检' },
  });
  const profile = sim.state.profiles.get(droneId);
  profile.serviceTypes = 'patrol';
  const radius = () => require('../server/sim/dispatch_engine').scoreCandidates(order)
    .find(c => c.drone === droneId).gates.radius;
  profile.radiusKm = 9;
  assert.equal(radius().ok, false);
  profile.radiusKm = 10;
  assert.equal(radius().ok, true);
  assert.match(radius().detail, /^10\.00\//);
});

test('weather routes only outstanding assigned stops, including merged parcels, once', async (t) => {
  const { order, droneId } = await dispatchFixture(t);
  const { weatherMeltdown, timeScale } = sim.state;
  t.after(() => Object.assign(sim.state, { weatherMeltdown, timeScale }));
  sim.state.weatherMeltdown = { active: false, landBatches: [] };
  const parcel = await insertOrder(t, { extra: { serviceType: 'downlink', cargoName: '种子' } });
  const pending = await insertOrder(t);
  sim.state.orders.push(parcel, pending);
  const { computeMergeSuggestions, executeMergedDispatch } = require('../server/sim/merge_engine');
  const item = computeMergeSuggestions().suggestions.find(s => s.primaryOrder.id === order.id &&
    s.secondaryOrder.id === parcel.id && !s.additionalOrders.length);
  assert.ok(item?.canMerge);
  await executeMergedDispatch({ ...item, primaryOrderId: order.id, secondaryOrderId: parcel.id, mode: 'confirm_b' });
  const { advanceWeatherOrder } = require('../server/sim/physics_loop');
  const { incidentId } = await sim.setWeatherMeltdown(true);
  assert.deepEqual(sim.state.weatherMeltdown.landRoutes, []);
  await assert.rejects(advanceWeatherOrder('plan', incidentId), { statusCode: 409 });
  await advanceWeatherOrder('issue', incidentId);
  assert.deepEqual(sim.state.weatherMeltdown.landRoutes, []);
  await assert.rejects(advanceWeatherOrder('publish', incidentId), { statusCode: 409 });
  await advanceWeatherOrder('plan', incidentId);
  const { landRoutes } = sim.state.weatherMeltdown;
  await assert.rejects(sim.cancelOrder(parcel.id, refundCancelledMiniappOrder), { statusCode: 409, message: /气象工单/ });
  assert.equal(order.extra.landTransfer, undefined);
  assert.equal(sim.state.weatherMeltdown.etaCommitText, '');
  await advanceWeatherOrder('publish', incidentId);
  assert.equal(order.extra.landTransfer.active, true);
  assert.equal(parcel.status, 'land_transfer');
  await assert.rejects(sim.cancelOrder(order.id, refundCancelledMiniappOrder), { statusCode: 409, message: /气象工单/ });
  assert.ok(order.extra.landTransfer.etaCommitText);
  const [stored] = await query("SELECT extra->>'$.landTransfer.active' AS active FROM delivery_order WHERE id=?", [order.id]);
  assert.equal(stored.active, 'true');
  assert.deepEqual(landRoutes.map(r => [r.orderId, r.fromPort, r.toPort]),
    [order, parcel].map(o => [o.id, o.from_port, o.to_port]));
  assert.equal(pending.status, 'pending');
  assert.equal(pending.extra.landTransfer, undefined);
  assert.deepEqual((await sim.setWeatherMeltdown(true)).landRoutes, landRoutes);
  assert.equal((await query("SELECT id FROM task WHERE drone_id=? AND status='aborted'", [droneId])).length, 2);
  await sim.setWeatherMeltdown(false);
  await assert.rejects(advanceWeatherOrder('publish', incidentId), { statusCode: 409 });
  assert.deepEqual(sim.state.weatherMeltdown.landRoutes, []);
  assert.ok(sim.state.orders.every(o => o.status === 'pending'));
});

test('weather diverts an ordinary return flight to the nearest port and keeps it grounded', async (t) => {
  const { droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const { weatherMeltdown, timeScale } = sim.state;
  t.after(() => Object.assign(sim.state, { weatherMeltdown, timeScale }));
  sim.state.weatherMeltdown = { ...weatherMeltdown, active: false };
  const near = sim.state.ports.get('P05');
  Object.assign(drone, { lat: near.lat + 0.0001, lon: near.lon, alt: 30, phase: 'returning', toId: drone.home.id });
  sim.setTimeScale(2);
  await sim.setWeatherMeltdown(true);
  assert.equal(sim.state.timeScale, 3);
  assert.deepEqual(sim.state.weatherMeltdown.landRoutes, []);
  assert.equal(sim.state.orders[0].status, 'pending');
  assert.equal(drone.toId, near.id);
  for (let i = 0; i < 300; i++) step(drone, 0.1);
  assert.equal(drone.phase, 'idle');
  assert.equal(drone.alt, 0);
  assert.equal(drone.parkPort.id, near.id);
});

test('routine order refresh imports new pending orders without requeueing assigned or flying ones', async t => {
  const { refreshOpenOrders } = require('../server/sim/persistence');
  const prior = sim.state.orders;
  sim.state.orders = [];
  t.after(() => { sim.state.orders = prior; });
  const pending = await insertOrder(t);
  const assigned = await insertOrder(t, { status: 'assigned' });
  const flying = await insertOrder(t, { status: 'in_flight' });
  await refreshOpenOrders();
  assert.ok(sim.state.orders.some(o => o.id === pending.id));
  for (const o of [assigned, flying]) {
    assert.ok(!sim.state.orders.some(x => x.id === o.id));
    const [row] = await query('SELECT status FROM delivery_order WHERE id=?', [o.id]);
    assert.equal(row.status, o.status);
  }
});

test('A uses the split share including cents and deducts the same workload cost annually', async (t) => {
  const { getFullAnalytics } = require('../server/analytics');
  const report = () => getFullAnalytics({ query, simState: sim.state });
  const before = (await report()).platformAnnualSummary;
  const id = fixtureId('O');
  await insertOrder(t, { id, status: 'delivered', extra: {
    splitGroupId: id, amount: 450, sortieAmount: 125.37, workloadModel: 'DJI FlyCart 30', workloadKm: 2.75,
  } });
  await query("INSERT INTO task (id, order_id, drone_id, status, actual_arrive) VALUES (?, ?, 'D01', 'arrived', NOW())", [fixtureId('T'), id]);
  const after = await report();
  const row = after.extendedInsights.taskCostBatches.find(b => b.batchId === id);
  assert.equal(row.actualPrice, 125.37);
  assert.equal(row.margin, Number((125.37 - row.totalTaskCost).toFixed(2)));
  const summary = after.platformAnnualSummary;
  assert.equal(Number((before.totalTripNetIncome - summary.totalTripNetIncome).toFixed(2)), row.totalTaskCost);
  assert.equal(summary.annualRealProfit, Number((summary.totalTripNetIncome - summary.totalFixedCost).toFixed(2)));
});

test('battery drill only permits maintenance after landing, cooling and logging, even across retries', async t => {
  const { order, droneId } = await dispatchFixture(t);
  const drone = sim.state.drones.get(droneId);
  const previous = sim.state.faultIncidents;
  sim.state.faultIncidents = [];
  t.after(() => { sim.state.faultIncidents = previous; });
  await sim.dispatchManual(order.id, droneId, 'confirm_b');
  const { incident } = await sim.injectFault(droneId);
  const act = action => sim.handleFaultBAction(incident.id, action);
  assert.equal((await sim.injectFault(droneId)).alreadyFaulted, true);
  assert.equal(sim.snapshot().awaitingBOrders.length, 0);
  await assert.rejects(act('rtb'), { statusCode: 409 });
  await sim.handleFaultCAction(incident.id);
  assert.equal((await sim.handleFaultCAction(incident.id)).duplicate, true);
  for (const action of ['cool', 'export_log', 'confirm_maintenance']) {
    await assert.rejects(act(action), { statusCode: 409 });
  }
  assert.throws(() => sim.manualControl(droneId, { on: true }), { statusCode: 409 });
  assert.deepEqual((await sim.fleetBatchCommand('return_all')).affected, []);
  assert.equal(drone.paused, true);
  await act('rtb');
  await assert.rejects(act('cool'), { statusCode: 409 });
  for (let i = 0; i < 2000 && incident.step === 'b_returning'; i++) step(drone, 0.1);
  assert.equal(incident.step, 'b_landed');
  await assert.rejects(act('rtb'), { statusCode: 409 });
  await assert.rejects(sim.droneCommand(droneId, 'reset'), { statusCode: 409 });
  assert.deepEqual((await sim.fleetBatchCommand('reset_faults')).affected, []);
  await act('cool');
  await assert.rejects(act('confirm_maintenance'), { statusCode: 409 });
  const first = await act('export_log');
  const second = await act('export_log');
  assert.equal(second.logContent, first.logContent);
  assert.ok(first.logContent.includes(order.id));
  const confirmations = await Promise.allSettled([act('confirm_maintenance'), act('confirm_maintenance')]);
  assert.equal(confirmations.filter(c => c.status === 'fulfilled').length, 1);
  assert.equal(incident.step, 'resolved');
  assert.equal((await act('confirm_maintenance')).duplicate, true);
  assert.equal(drone.phase, 'fault');
  await sim.droneCommand(droneId, 'reset');
  assert.equal(drone.phase, 'idle');
  assert.equal(order.hold, true);
});

test('a full fleet alert in the same millisecond preserves every open incident and ignores unconfirmed orders', async t => {
  const { order, droneId } = await dispatchFixture(t);
  order.confirmStatus = 'unconfirmed';
  const prior = sim.state.faultIncidents;
  sim.state.faultIncidents = [];
  const ids = [droneId];
  t.after(async () => {
    sim.state.faultIncidents = prior;
    await require('../server/db').drainDatabase();
    for (const id of ids.slice(1)) {
      sim.state.drones.delete(id);
      await query('DELETE FROM event_log WHERE drone_id=?', [id]);
    }
  });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  while (ids.length < 12) {
    const id = fixtureId('D');
    sim.state.drones.set(id, { ...sim.state.drones.get(droneId), id });
    ids.push(id);
  }
  const incidents = await Promise.all(ids.map(id => sim.injectFault(id)));
  assert.equal(order.status, 'pending');
  assert.equal(new Set(incidents.map(r => r.incident.id)).size, ids.length);
  const open = sim.snapshot().faultIncidents;
  assert.deepEqual(open.map(i => i.droneId).sort(), [...ids].sort());
  await sim.handleFaultCAction(incidents[0].incident.id);
  assert.equal(sim.state.drones.get(droneId).faultFrozen, true);
});

test('recovery aborts stale tasks, releases the matching aircraft and prevents cost approval', async t => {
  const { recoverInterruptedOrder } = require('../server/sim/persistence');
  const { approveCost } = require('../server/cost_review');
  const { order, droneId } = await dispatchFixture(t);
  await sim.dispatchManual(order.id, droneId, 'confirm_b');
  const taskId = sim.state.drones.get(droneId).taskId;
  t.after(async () => query('DELETE FROM audit_log WHERE target_id=?', [taskId]));
  const recover = () => recoverInterruptedOrder({ id: order.id, status: 'assigned' }, 'confirmed', false, 'confirm_b');
  assert.equal(await recover(), true);
  assert.equal(await recover(), false);
  const [row] = await query(`SELECT o.status, t.status task_status, d.current_task_id
    FROM task t JOIN drone d ON t.drone_id=d.id JOIN delivery_order o ON t.order_id=o.id WHERE t.id=?`, [taskId]);
  assert.equal(row.status, 'pending');
  assert.equal(row.task_status, 'aborted');
  assert.equal(row.current_task_id, null);
  assert.equal(sim.state.drones.get(droneId).persistedTaskId, null);
  await assert.rejects(approveCost({ taskId, replacement: false }), { statusCode: 409 });
});

test('admin and miniapp show only the replacement aircraft, even when the original task was planned later', async t => {
  const user = { id: fixtureId('U') };
  const extra = { source: 'miniapp', serviceType: 'lift', payMode: 'credit', userId: user.id };
  const { id } = await insertOrder(t, { extra });
  const oldDrone = fixtureId('D'), newDrone = fixtureId('D');
  const admin = require('../server/routes/orders').getRoutes;
  const mini = require('../server/routes/miniapp').getRoutes;
  const addTask = (drone, status, depart) => query(
    'INSERT INTO task (id,order_id,drone_id,status,planned_depart) VALUES (?,?,?,?,?)',
    [fixtureId('T'), id, drone, status, depart]);
  await addTask(oldDrone, 'aborted', new Date(Date.now() + 60000));
  const check = async expected => {
    const { orders } = await admin['/api/orders']({ limit: 200 });
    const order = orders.find(o => o.id === id);
    assert.equal(order.drone_id, expected);
    assert.equal(order.assignedDrone, expected);
    const mine = await mini['/api/miniapp/orders']({}, null, null, user);
    assert.equal(mine.orders.length, 1);
    assert.equal(mine.orders[0].droneId, expected);
    const detail = await mini['/api/miniapp/order/track']({ id }, null, null, user);
    assert.equal(detail.order.sorties[0].droneId, expected);
  };
  await check(null);
  await addTask(newDrone, 'assigned', new Date());
  await query("UPDATE delivery_order SET status='assigned' WHERE id=?", [id]);
  await check(newDrone);
});

test('snapshots retain older open batches and prioritize replacements, limiting only history', t => {
  const previous = sim.state.orders;
  t.after(() => { sim.state.orders = previous; });
  const orders = Array.from({ length: 113 }, (_, i) => ({
    id: 'Wbatch-' + i, status: 'pending', weight_kg: 50, from_port: 'P04', to_port: 'P08',
    extra: { batch: 'B' + Math.floor(i / 28), serviceType: 'lift' },
  }));
  orders.at(-1).extra.replacementFor = 'D03';
  sim.state.orders = [{ id: 'old', status: 'delivered' }, ...orders];
  const snap = sim.snapshot();
  assert.equal(snap.orderStats.pending, orders.length);
  assert.equal(snap.orders[0].id, orders.at(-1).id);
  assert.deepEqual(new Set(snap.orders.map(o => o.id)), new Set(orders.map(o => o.id)));
});

test('D preflight agrees with the C battery budget and blocks a new no-fly zone at a later stop', async t => {
  const { computeMergeSuggestions, executeMergedDispatch } = require('../server/sim/merge_engine');
  const { order, droneId } = await dispatchFixture(t);
  const secondary = await insertOrder(t, { extra: { serviceType: 'lift', cargoName: '农产品' } });
  const prior = { zones: sim.state.noflyZones, p6: sim.state.ports.get('P06') };
  t.after(() => {
    sim.state.noflyZones = prior.zones;
    if (prior.p6) sim.state.ports.set('P06', prior.p6);
    else sim.state.ports.delete('P06');
  });
  sim.state.noflyZones = [];
  sim.state.ports.set('P05', { id: 'P05', name: '首站', lat: 31.466, lon: 106.012 });
  const last = { id: 'P06', name: '次站', lat: 31.467, lon: 106.012 };
  sim.state.ports.set('P06', last);
  secondary.to_port = last.id;
  sim.state.orders.push(secondary);
  await query("UPDATE delivery_order SET to_port='P06' WHERE id=?", [secondary.id]);
  const pair = computeMergeSuggestions().suggestions.find(s => s.canMerge && s.primaryOrder.id === order.id);
  assert.ok(pair);
  await executeMergedDispatch({ ...pair, primaryOrderId: order.id, secondaryOrderId: secondary.id, mode: 'confirm_b' });
  const board = () => sim.snapshot().awaitingBOrders.find(o => o.id === order.id);
  const initial = board();
  assert.equal(initial.combinedKg, 40);
  assert.equal(initial.estBatteryPct, pair.metrics.needBatteryPct);
  assert.equal(initial.preflightOk, true);
  sim.state.noflyZones = [{ ...last, id: 'closed', active: true, radiusM: 30 }];
  assert.equal(board().nfzClear, false);
  await assert.rejects(sim.confirmByB(order.id, 'B', initial.taskId), { statusCode: 409 });
  assert.equal(sim.state.drones.get(droneId).phase, 'awaiting_b');
  sim.state.noflyZones = [];
  await sim.confirmByB(order.id, 'B', initial.taskId);
  assert.equal(sim.state.drones.get(droneId).phase, 'loading');
});
