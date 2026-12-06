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
  const { resolveManualFlightTarget } = await import('../src/geo/manualFlightLeg.mjs');
  assert.deepEqual(resolveManualFlightTarget(manualDrone, order, ports, portNames), pickup);
  assert.deepEqual(resolveManualFlightTarget(manualDrone, undefined, ports, portNames), pickup);
});

test('manual delivery switches to the drop-off even while telemetry points to the pickup', async () => {
  const { resolveManualFlightTarget } = await import('../src/geo/manualFlightLeg.mjs');
  const takingOff = { ...manualDrone, stage: 'to_dest', lon: pickup[0], lat: pickup[1] };
  assert.deepEqual(resolveManualFlightTarget(takingOff, order, ports, portNames), destination);
  assert.deepEqual(resolveManualFlightTarget(takingOff, undefined, ports, portNames), destination);
});

test('takeover during initial takeoff resolves zero-length placeholder endpoints', async () => {
  const { resolveManualFlightTarget } = await import('../src/geo/manualFlightLeg.mjs');
  const takingOff = { ...manualDrone, legFrom: pickup, legTo: pickup };
  assert.deepEqual(resolveManualFlightTarget(takingOff, { ...order, status: 'assigned' }, ports, portNames), pickup);
});

test('manual guidance is limited to an active, B-confirmed delivery leg', async () => {
  const { resolveManualFlightTarget } = await import('../src/geo/manualFlightLeg.mjs');
  for (const changes of [
    { status: 'enroute' }, { stage: 'returning' }, { orderId: null }, { orderId: 'O2' },
    { planMeta: { ...manualDrone.planMeta, bConfirmed: false } },
    { planMeta: { ...manualDrone.planMeta, dispatchMode: 'auto' } },
  ]) {
    assert.equal(resolveManualFlightTarget({ ...manualDrone, ...changes }, order, ports, portNames), null);
  }
  for (const status of ['delivered', 'cancelled', 'pending']) {
    assert.equal(resolveManualFlightTarget(manualDrone, { ...order, status }, ports, portNames), null);
  }
});

test('the controlled drone takes priority over another manual drone and the selected drone', async () => {
  const { selectManualFlightDrone } = await import('../src/geo/manualFlightLeg.mjs');
  const other = { id: 'D1', status: 'manual' };
  const controlled = { id: 'D2', status: 'manual' };
  const automatic = { id: 'D3', status: 'enroute' };
  const placed = [other, controlled, automatic];

  assert.equal(selectManualFlightDrone(placed, controlled.id, automatic.id), controlled);
  assert.equal(selectManualFlightDrone(placed, null, controlled.id), controlled);
  assert.equal(selectManualFlightDrone(placed, null, automatic.id), null);
  assert.equal(selectManualFlightDrone(placed, null, null), other);
  assert.equal(selectManualFlightDrone([automatic], null, null), null);
});

test('the manual guidance profile keeps the planned bend and clears a ridge with fixed endpoints', async () => {
  const { buildGuidanceProfile } = await import('../src/geo/guidanceProfile.mjs');
  const detour = [{ x: 0, z: 0 }, { x: 60, z: 40 }, { x: 180, z: 40 }];
  const groundAt = (x) => x > 80 && x < 110 ? 110 : 0;
  const points = buildGuidanceProfile(detour, 32, 2, groundAt);

  assert.deepEqual([points[0].x, points[0].y, points[0].z], [0, 32, 0]);
  assert.deepEqual([points.at(-1).x, points.at(-1).y, points.at(-1).z], [180, 2, 40]);
  assert.ok(points.some(({ x, z }) => x === 60 && z === 40));
  assert.ok(points.some(({ x, y }) => x > 80 && x < 110 && y >= 138));
  assert.ok(points.slice(1, -1).every(({ x, y }) => y > groundAt(x)));
});

test('the manual guidance profile supports a vertical approach to the destination', async () => {
  const { buildGuidanceProfile } = await import('../src/geo/guidanceProfile.mjs');
  const port = { x: 60, z: 40 };
  const points = buildGuidanceProfile([port, port], 24, 2, () => 0);

  assert.deepEqual(points.map(({ x, y, z }) => [x, y, z]), [[60, 24, 40], [60, 2, 40]]);
});

test('parallel transport frames stay orthonormal on detours and purely vertical descents', async () => {
  const {
    computePolylineArcLengths,
    computeParallelTransportFrames,
  } = await import('../src/geo/manualRouteGeometry.mjs');

  const detourPts = [
    { x: 0, y: 40, z: 0 },
    { x: 0, y: 40, z: 0 }, // duplicate point should be dropped
    { x: 60, y: 68, z: 40 },
    { x: 180, y: 50, z: 40 },
  ];
  const { points, distances, totalLength, horizontalLength } = computePolylineArcLengths(detourPts);
  assert.equal(points.length, 3);
  assert.equal(distances[0], 0);
  assert.ok(totalLength > horizontalLength && horizontalLength > 190);

  for (const series of [points, [{ x: 10, y: 30, z: 20 }, { x: 10, y: 2, z: 20 }]]) {
    const { tangents, normals, binormals } = computeParallelTransportFrames(series);
    assert.equal(tangents.length, series.length);
    for (let i = 0; i < series.length; i++) {
      const t = tangents[i];
      const n = normals[i];
      const b = binormals[i];
      assert.ok(Math.abs(Math.hypot(t.x, t.y, t.z) - 1) < 1e-6);
      assert.ok(Math.abs(Math.hypot(n.x, n.y, n.z) - 1) < 1e-6);
      assert.ok(Math.abs(Math.hypot(b.x, b.y, b.z) - 1) < 1e-6);
      assert.ok(Math.abs(t.x * n.x + t.y * n.y + t.z * n.z) < 1e-5);
      assert.ok(Math.abs(t.x * b.x + t.y * b.y + t.z * b.z) < 1e-5);
      assert.ok(Math.abs(n.x * b.x + n.y * b.y + n.z * b.z) < 1e-5);
    }
  }
});

test('manual route chevrons, dash metrics, and detour corners align with the flight direction', async () => {
  const { buildGuidanceProfile } = await import('../src/geo/guidanceProfile.mjs');
  const {
    computePolylineArcLengths,
    computeRouteDashMetrics,
    sampleChevronPlacements,
    findDetourCornerPoints,
  } = await import('../src/geo/manualRouteGeometry.mjs');

  const waypoints = [{ x: 0, z: 0 }, { x: 120, z: 80 }, { x: 320, z: 80 }];
  const profile = buildGuidanceProfile(waypoints, 35, 10, () => 0);
  const { points, distances, totalLength } = computePolylineArcLengths(profile);

  const metrics = computeRouteDashMetrics(totalLength);
  assert.ok(metrics.dashPeriod > 10 && metrics.dashPeriod <= 40);
  assert.ok(metrics.wavePeriod >= 96 && metrics.waveSpeed >= 54);

  const chevrons = sampleChevronPlacements(points, distances, totalLength);
  assert.ok(chevrons.length >= 3);
  for (let i = 1; i < chevrons.length; i++) {
    assert.ok(chevrons[i].distance > chevrons[i - 1].distance);
  }
  assert.ok(chevrons[0].tangent.x > 0 && chevrons[0].tangent.z > 0);
  assert.ok(chevrons.at(-1).tangent.x > 0.8);

  const corners = findDetourCornerPoints(points, distances, waypoints);
  assert.equal(corners.length, 1);
  assert.equal(corners[0].pos.x, 120);
  assert.equal(corners[0].pos.z, 80);
  assert.ok(corners[0].distance > 0 && corners[0].distance < totalLength);
});

test('polyline progress projection maps autonomous flight positions onto cumulative arc length', async () => {
  const {
    computePolylineArcLengths,
    projectPointOntoPolylineDistance,
  } = await import('../src/geo/manualRouteGeometry.mjs');

  const route = [
    { x: 0, y: 40, z: 0 },
    { x: 100, y: 40, z: 0 },
    { x: 100, y: 40, z: 100 },
  ];
  const { points, distances, totalLength } = computePolylineArcLengths(route);

  assert.equal(projectPointOntoPolylineDistance({ x: 0, z: 0 }, points, distances), 0);
  assert.ok(Math.abs(projectPointOntoPolylineDistance({ x: 50, z: 4 }, points, distances) - 50) < 1e-6);
  assert.ok(Math.abs(projectPointOntoPolylineDistance({ x: 102, z: 60 }, points, distances) - 160) < 1e-6);
  assert.ok(Math.abs(projectPointOntoPolylineDistance({ x: 100, z: 140 }, points, distances) - totalLength) < 1e-6);
});

test('smoothRouteCurvePoints softens sharp detour bends while preserving endpoints and terrain clearance', async () => {
  const { buildGuidanceProfile } = await import('../src/geo/guidanceProfile.mjs');
  const { smoothRouteCurvePoints } = await import('../src/geo/manualRouteGeometry.mjs');

  const waypoints = [{ x: 0, z: 0 }, { x: 140, z: 100 }, { x: 320, z: 100 }];
  const groundAt = (x) => (x > 160 && x < 220 ? 85 : 0);
  const raw = buildGuidanceProfile(waypoints, 30, 8, groundAt);
  const smooth = smoothRouteCurvePoints(raw, groundAt, { lateralArcM: 0 });

  assert.ok(smooth.length >= 40);
  assert.deepEqual([smooth[0].x, smooth[0].y, smooth[0].z], [0, 30, 0]);
  assert.deepEqual([smooth.at(-1).x, smooth.at(-1).y, smooth.at(-1).z], [320, 8, 100]);
  assert.ok(smooth.slice(1, -1).every((p) => p.y >= groundAt(p.x) + 3));

  // Verify consecutive segment turn angles stay gentle (no abrupt V-kink)
  let maxTurnCos = 1;
  for (let i = 1; i < smooth.length - 1; i++) {
    const a = smooth[i - 1], b = smooth[i], c = smooth[i + 1];
    const v1x = b.x - a.x, v1y = b.y - a.y, v1z = b.z - a.z;
    const v2x = c.x - b.x, v2y = c.y - b.y, v2z = c.z - b.z;
    const l1 = Math.hypot(v1x, v1y, v1z), l2 = Math.hypot(v2x, v2y, v2z);
    if (l1 > 1e-4 && l2 > 1e-4) {
      const cosA = (v1x * v2x + v1y * v2y + v1z * v2z) / (l1 * l2);
      if (cosA < maxTurnCos) maxTurnCos = cosA;
    }
  }
  assert.ok(maxTurnCos > 0.96, `expected gentle curvature without sharp kinks, got min cos=${maxTurnCos}`);
});
