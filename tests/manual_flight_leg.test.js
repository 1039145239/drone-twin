const assert = require('node:assert/strict');
const { test } = require('node:test');

const home = [106, 31];
const pickup = [106.01, 31.01];
const destination = [106.02, 31.02];
const ports = new Map([['P01', home], ['P02', pickup], ['P03', destination]]);
const portNames = new Map([['取货点', pickup], ['送货点', destination]]);
const order = { id: 'O1', from_port: 'P02', to_port: 'P03', status: 'in_flight' };
const manualDrone = {
  status: 'manual', stage: 'to_pickup', orderId: 'O1', homeId: 'P01',
  planMeta: { orderId: 'O1', dispatchMode: 'confirm_b', bConfirmed: true, fromName: '取货点', toName: '送货点' },
  lon: 106.005, lat: 31.005, legFrom: home, legTo: pickup,
};

test('manual pickup uses the current flight leg when telemetry is ready', async () => {
  const { resolveManualFlightLeg } = await import('../src/geo/manualFlightLeg.mjs');
  const route = resolveManualFlightLeg(manualDrone, order, ports, portNames);
  assert.deepEqual(route.start, home);
  assert.deepEqual(route.end, pickup);
  assert.equal(resolveManualFlightLeg(manualDrone, undefined, ports, portNames).key, route.key);
});

test('manual delivery switches to the drop-off even while telemetry points to the pickup', async () => {
  const { resolveManualFlightLeg } = await import('../src/geo/manualFlightLeg.mjs');
  const takingOff = { ...manualDrone, stage: 'to_dest', lon: pickup[0], lat: pickup[1] };
  const route = resolveManualFlightLeg(takingOff, order, ports, portNames);
  assert.deepEqual(route.start, pickup);
  assert.deepEqual(route.end, destination);
  assert.notEqual(route.key, resolveManualFlightLeg(manualDrone, order, ports, portNames).key);
  assert.equal(resolveManualFlightLeg({ ...takingOff, legFrom: pickup, legTo: destination }, order, ports, portNames).key, route.key);
  assert.equal(resolveManualFlightLeg(takingOff, undefined, ports, portNames).key, route.key);
});

test('takeover during initial takeoff resolves zero-length placeholder endpoints', async () => {
  const { resolveManualFlightLeg } = await import('../src/geo/manualFlightLeg.mjs');
  const route = resolveManualFlightLeg({ ...manualDrone, legFrom: pickup, legTo: pickup }, { ...order, status: 'assigned' }, ports, portNames);
  assert.deepEqual(route.start, home);
  assert.deepEqual(route.end, pickup);
});

test('manual guidance is limited to an active, B-confirmed delivery leg', async () => {
  const { resolveManualFlightLeg } = await import('../src/geo/manualFlightLeg.mjs');
  for (const changes of [
    { status: 'enroute' }, { stage: 'returning' }, { orderId: null }, { orderId: 'O2' },
    { planMeta: { ...manualDrone.planMeta, bConfirmed: false } },
    { planMeta: { ...manualDrone.planMeta, dispatchMode: 'auto' } },
  ]) {
    assert.equal(resolveManualFlightLeg({ ...manualDrone, ...changes }, order, ports, portNames), null);
  }
  for (const status of ['delivered', 'cancelled', 'pending']) {
    assert.equal(resolveManualFlightLeg(manualDrone, { ...order, status }, ports, portNames), null);
  }
});
