const { test } = require('node:test');
const assert = require('node:assert/strict');
const { receive, clean, planBatch } = require('../shared/operations.mjs');
const ports = Array.from({ length: 9 }, (_, i) => ({ id: 'P0' + (i + 1), name: '站点' + (i + 1) }));
const config = { seed: 123, day: '2026-12-14', cap: 50, hour: 18, threshold: 10, groups: [[1, 2, 3]], split: [11] };
test('34 arrivals, 3 duplicates, 2 returns, 29 valid orders with real comparisons', () => {
  const rows = receive(123, 50, ports);
  assert.equal(rows.length, 34);
  const { valid, logs } = clean(rows);
  assert.equal(valid.length, 29);
  assert.equal(logs.filter((l) => l.bad).length, 2);
  assert.match(logs[0].text, /第7单与第3单.*12分钟/);
  rows[6].minute = rows[2].minute + 30;
  assert.equal(clean(rows).valid.length, 29);
  rows[6].minute++;
  assert.equal(clean(rows).valid.length, 30);
  rows[6].extra = { cargoName: '建筑砂石' };
  assert.equal(clean(rows).valid.length, 29);
});
for (const cap of [30, 50])
  test('split, consolidate and keep original promises at ' + cap + ' kg', () => {
    const { orders, flights } = planBatch({ ...config, cap }, ports);
    assert.equal(orders.length, 29);
    assert.equal(new Set(orders.map((o) => o.wave)).size, 3);
    assert.equal(new Set(flights.map((f) => f.task)).size, flights.length);
    assert.equal(flights.find((f) => f.ids.length === 3).kg, cap);
    assert(flights.every((f) => f.kg <= cap));
    assert.equal(
      flights.reduce((a, f) => a + f.kg, 0),
      orders.reduce((a, o) => a + o.kg, 0),
    );
    assert(orders.every((o) => flights.some((f) => f.ids.includes(o.id) && f.promise_time === o.promise_time)));
    assert(orders.filter((o) => o.wave === 2).every((o) => o.promise_time.startsWith('2026-12-15')));
  });
test('invalid merges and repeated members rejected', () => {
  for (const groups of [
    [[1, 4]],
    [
      [1, 2],
      [2, 3],
    ],
    [[1, 1]],
    [[1, 7]],
  ])
    assert.throws(() => planBatch({ ...config, groups }, ports));
});

test('reject invalid, duplicate and unnecessary split requests', () => {
  for (const split of [[7], [12], [999], [11, 11], [1], [11, 3]])
    assert.throws(() => planBatch({ ...config, split }, ports), /超重/);
  for (const cap of [0, -1, Infinity]) assert.throws(() => planBatch({ ...config, cap }, ports), /载荷/);
});
test('multi-order suggestions count all added revenue, travel distance and actual overload', () => {
  const { state } = require('../server/sim/state');
  const { computeMergeSuggestions } = require('../server/sim/merge_engine');
  const { haversine } = require('../server/sim/pathfinding');
  const { DISTANCE_SCALE } = require('../shared/pricing.mjs');
  const points = ['P01', 'P02', 'P03', 'P04'].map((id, i) => ({
    id,
    name: id,
    lat: 31 + i * 0.0008,
    lon: 106 + i * 0.0003,
  }));
  const home = points[0],
    d = { id: 'D01', home, lat: home.lat, lon: home.lon, phase: 'idle', battery: 100, model: 'T100S' };
  const profile = {
    healthScore: 95,
    reviewStatus: 'approved',
    maxPayloadKg: 50,
    weeklySlots: '全周 全天',
    serviceTypes: 'lift',
    airspaceZone: '全区适飞走廊',
    radiusKm: 30,
  };
  const orders = points
    .slice(1)
    .map((point, i) => ({
      id: 'M' + i,
      from_port: home.id,
      to_port: point.id,
      weight_kg: 8,
      status: 'pending',
      extra: { serviceType: 'lift', cargoName: '柑橘农产品', amount: 10 + i },
    }));
  const backup = { ...state };
  Object.assign(state, {
    ports: new Map(points.map((p) => [p.id, p])),
    drones: new Map([[d.id, d]]),
    profiles: new Map([[d.id, profile]]),
    orders,
    noflyZones: [],
    ignoredMergePairs: new Set(),
  });
  try {
    assert.equal(computeMergeSuggestions().suggestions.some(s => s.canMerge), false, 'negative aggregate margin');
    orders[0].extra.amount = 180;
    const list = computeMergeSuggestions().suggestions;
    const triple = list.find((s) => s.additionalOrders.length === 1);
    const pair = list.find(
      (s) => s.primaryOrder.id === 'M0' && s.secondaryOrder.id === 'M1' && !s.additionalOrders.length,
    );
    assert.ok(triple?.canMerge);
    assert.equal(triple.metrics.combinedWeightKg, 24);
    assert.equal(triple.metrics.secondaryRevenue, 23);
    assert.equal(triple.metrics.deltaMargin, +(23 - triple.metrics.incrementalCost).toFixed(2));
    assert.ok(triple.corridor.incrementalKm > pair.corridor.incrementalKm);
    const dist = (p) => haversine(home.lat, home.lon, p.lat, p.lon);
    assert.equal(
      pair.corridor.incrementalKm,
      +(Math.round(2 * (dist(points[2]) - dist(points[1])) * DISTANCE_SCALE) / 1000).toFixed(2),
    );
    orders[2].to_port = orders[1].to_port = orders[0].to_port;
    assert.equal(computeMergeSuggestions().suggestions[0].corridor.incrementalKm, 0);
    orders[0].weight_kg = orders[1].weight_kg = 30;
    const overloaded = computeMergeSuggestions().suggestions.find((s) => s.metrics.combinedWeightKg === 60);
    assert.equal(overloaded.canMerge, false);
    assert.equal(overloaded.metrics.loadFactorPct, 120);
    state.mergeMaxOrders = 2;
    state.mergeMinBatteryPct = 20;
    state.orders = Array.from({ length: 5 }, (_, i) => ({ ...orders[0], id: 'X' + i, weight_kg: 4 }));
    const pairs = computeMergeSuggestions({ includeAll: true }).suggestions;
    assert.equal(pairs.length, 10);
    assert.ok(pairs.every(s => s.canMerge && !s.additionalOrders.length));
    state.mergeMinBatteryPct = 100;
    const all = computeMergeSuggestions({ includeAll: true }).suggestions;
    assert.ok(all.every(s => !s.canMerge && !s.checks.battery.ok));
    const groups = require('../server/sim/merge_engine').mergeGroups(all);
    assert.equal(groups.length, 10);
    assert.ok(groups.every(g => g.ids.length === 2));
  } finally {
    delete state.mergeMinBatteryPct;
    delete state.mergeMaxOrders;
    Object.assign(state, backup);
  }
});

test('priority arrivals stay separate by default and B cannot pre-merge the parcel, patrol or charity slot', () => {
  const { rows, orders, flights } = planBatch(config, ports);
  assert.ok(Math.max(...rows.map(o => o.minute)) < 30);
  const priority = orders.filter(o => o.extra.priorityBatch);
  assert.equal(priority.length, 9);
  assert.ok(priority.every(o => o.from === 'P04' && o.wave !== 2));
  assert.equal(priority.filter(o => o.kg === 5 && o.to === 'P08' && o.extra.cargoName === '柑橘农产品').length, 6);
  assert.deepEqual(priority.filter(o => o.to === 'P05').map(o => [o.kg, o.extra.serviceType]), [[6, 'downlink'], [15, 'patrol']]);
  const patrol = priority.find(o => o.extra.serviceType === 'patrol');
  assert.equal(patrol.extra.cargoName, '植保巡田');
  assert.equal(patrol.extra.acreage, 16);
  assert.equal(flights[0].extra.cargoName, '急需药品');
  assert.ok(flights[0].kg > 0 && flights[0].kg <= 10);
  assert.ok(flights.slice(0, 9).every(f => f.extra.priorityBatch && f.ids.length === 1));
  for (const ids of [[14, 21], [14, 22], [14, 23], [21, 22]]) {
    assert.throws(() => planBatch({ ...config, groups: [ids] }, ports), /同地块/);
  }
});

test('B can consolidate six citrus orders into one 30 kg flight without losing the original orders', () => {
  const citrus = [14, 15, 16, 18, 19, 20];
  const ids = citrus.map(n => 'NY0' + n);
  for (const cap of [30, 50]) {
    const { orders, flights } = planBatch({ ...config, cap, groups: [[1, 2, 3], citrus] }, ports);
    const group = flights.filter(f => f.ids.some(id => ids.includes(id)));
    assert.equal(group.length, 1);
    assert.deepEqual(group[0].ids, ids);
    assert.equal(group[0].kg, 30);
    assert.equal(group[0].to, 'P08');
    assert.ok(group[0].extra.priorityBatch);
    assert.equal(orders.length, 29);
    assert.equal(orders.reduce((sum, o) => sum + o.kg, 0), flights.reduce((sum, f) => sum + f.kg, 0));
  }
  const partial = planBatch({ ...config, groups: [citrus.slice(0, 4)] }, ports);
  assert.equal(partial.flights.find(f => f.ids.length === 4).kg, 20);
  assert.equal(partial.flights.filter(f => f.ids.length === 1 && ids.includes(f.id)).length, 2);
  assert.throws(() => planBatch({ ...config, cap: 29, groups: [citrus] }, ports), /载荷/);
  assert.throws(() => planBatch({ ...config, groups: [citrus, [14, 15]] }, ports), /未处理/);
});

test('60-day demo history is stable, additive and responds to the cleaned batch', () => {
  const { dailyHistory, forecastRate } = require('../shared/order_rate.mjs');
  const time = Date.parse('2026-12-19T23:59:00+08:00');
  const history = dailyHistory(time);
  assert.equal(history.length, 60);
  assert.equal(history.at(-1).date, '2026-12-18');
  assert.deepEqual(history, dailyHistory(time));
  assert.deepEqual(history.slice(1), dailyHistory(time + 86400000).slice(0, -1));
  for (const day of history) {
    assert.equal(day.halves.length, 48);
    assert.ok(day.halves.every(v => v >= 5 && v <= 25));
    assert.ok(day.hours.every((v, i) => v >= 20 && v <= 60 && v === day.halves[2*i] + day.halves[2*i+1]));
  }
  const base = forecastRate(history, null, time);
  const predicted = forecastRate(history, 29, time);
  assert.ok(predicted.normal.every((v, i) => v > base.normal[i] && v < predicted.peak[i]));
  assert.ok(predicted.normal[1] > predicted.normal[0]);
});

test('A uses the dispatch workload and labels any shortfall as a service loss', () => {
  const { calculateReview } = require('../server/cost_review');
  const input = { model: 'DJI T100S', weightKg: 21, km: 2.7, revenue: 121 };
  const result = calculateReview(input);
  assert.equal(result.margin, 5);
  assert.equal(result.result, '盈利');
  assert.equal(calculateReview({ ...input, revenue: 115.99 }).result, '微亏（敬老服务单）');
  assert.equal(calculateReview({ ...input, revenue: 116 }).margin, 0);
});

test('fractional payload limits never create a zero-weight extra flight on exact division', () => {
  const cap = 5.8;
  const { valid } = clean(receive(1, cap, ports));
  const split = valid.filter(o => o.kg > cap).map(o => o.n);
  const { flights } = planBatch({ ...config, seed: 1, cap, split }, ports);
  const heavy = flights.filter(f => f.n === 11);
  assert.equal(heavy.length, 15);
  assert.ok(heavy.every(f => f.kg === cap));
  assert.ok(flights.every(f => f.kg >= 0.01 && f.kg <= cap));
  const sum = rows => rows.reduce((s, row) => s + Math.round(row.kg * 100), 0);
  assert.equal(sum(flights), sum(valid));
});

test('NY022 retains the original promise and only upgrades the fixed patrol task', () => {
  const { upgradePatrolPromise } = require('../shared/operations.mjs');
  const expected = planBatch(config, ports).orders.find(row => row.id === 'NY022');
  const old = { ...expected, plot: expected.dest + ' · 农产品吊运', crop: '农产品吊运',
    extra: { priorityBatch: true, serviceType: 'lift', cargoName: '农产品吊运' } };
  assert.deepEqual(upgradePatrolPromise(old), expected);
  const other = { ...old, id: 'NY021' };
  assert.equal(upgradePatrolPromise(other), other);
  assert.equal(upgradePatrolPromise(expected), expected);
});

test('C checks all eligible aircraft for patrol and the full manually selected cargo load', (t) => {
  const { state } = require('../server/sim/state');
  const { computeMergeSuggestions } = require('../server/sim/merge_engine');
  const backup = { ...state };
  t.after(() => {
    for (const key of Object.keys(state)) if (!(key in backup)) delete state[key];
    Object.assign(state, backup);
  });
  const home = { id: 'P04', lat: 31.4645, lon: 106.0133 };
  const target = { id: 'P05', lat: 31.4693, lon: 106.0095 };
  const drone = { home, lat: home.lat, lon: home.lon, battery: 100, phase: 'idle' };
  const profile = {
    model: 'DJI T100S', healthScore: 95, reviewStatus: 'approved', maxPayloadKg: 50,
    weeklySlots: '全周 全天', serviceTypes: 'lift,spray', airspaceZone: '全区适飞走廊', radiusKm: 7.8,
  };
  const parcel = {
    id: 'NY021', weight_kg: 6, from_port: home.id, to_port: target.id, status: 'pending',
    extra: { serviceType: 'downlink', priorityBatch: true, cargoName: '普通包裹' },
  };
  const patrol = {
    ...parcel, id: 'NY022', weight_kg: 15,
    extra: { serviceType: 'patrol', priorityBatch: true, cargoName: '植保巡田', acreage: 16 },
  };
  Object.assign(state, {
    ports: new Map([[home.id, home], [target.id, target]]),
    drones: new Map([['D01', { ...drone, id: 'D01' }], ['D02', { ...drone, id: 'D02', battery: 99 }]]),
    profiles: new Map([['D01', profile], ['D02', profile]]),
    orders: [parcel, patrol], noflyZones: [], ignoredMergePairs: new Set(), mergeMaxOrders: 4,
  });
  const selected = () => computeMergeSuggestions({ orderIds: state.orders.map(o => o.id) }).suggestions[0];
  assert.equal(selected().droneId, 'D01');
  for (const change of [{ maxPayloadKg: 20 }, { serviceTypes: 'lift' }, { radiusKm: 1 }]) {
    state.profiles.set('D01', { ...profile, ...change });
    const item = selected();
    assert.equal(item.droneId, 'D02');
    assert.ok(item.canMerge);
    assert.equal(item.metrics.combinedWeightKg, 21);
  }
  patrol.assignedDrone = 'D01';
  assert.equal(selected().canMerge, false);
  state.orders = Array.from({ length: 4 }, (_, i) => ({
    ...parcel, id: 'X' + i, weight_kg: 5, extra: { ...parcel.extra, serviceType: 'lift', cargoName: '柑橘', price: 40 },
  }));
  state.profiles.set('D01', { ...profile, maxPayloadKg: 15 });
  const group = selected();
  assert.equal(group.droneId, 'D02');
  assert.equal(group.metrics.combinedWeightKg, 20);
  assert.ok(group.canMerge);
  state.profiles.set('D02', { ...profile, maxPayloadKg: 19 });
  assert.equal(selected().canMerge, false);
});
