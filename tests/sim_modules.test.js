const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, drainDatabase } = require('../server/db');
const sim = require('../server/sim');
const { state } = require('../server/sim/state');
const pathfinding = require('../server/sim/pathfinding');
const persistence = require('../server/sim/persistence');

const EXPECTED_EXPORTS = [
  'start', 'snapshot', 'state', 'setTimeScale', 'importPoolDrones', 'setConfirmMode', 'setMergeRules', 'refreshDispatchCostModel',
  'confirmOrder', 'previewSplitOrder', 'confirmSplitOrder', 'addManualOrder', 'releaseOrderHold', 'cancelOrder', 'markPaymentSucceeded',
  'scoreForOrder', 'dispatchManual', 'confirmByB', 'switchToAuto', 'createSplitOrder',
  'injectFault', 'handleFaultCAction', 'handleFaultBAction', 'setWeatherMeltdown', 'setFleetPolicy', 'fleetBatchCommand',
  'createDroneProfile', 'updateProfile', 'judgeProfile',
  'getPilotDevices', 'manageZone', 'getLedger', 'droneCommand', 'manualControl',
  'injectConflict', 'pushConflictToB', 'resolveConflict', 'redispatch', 'injectAbort',
  'planSafePath', 'segmentHitsActiveNoFly', 'pointInActiveNoFly',
];

const originalZones = state.noflyZones.map((z) => ({ ...z }));

describe('Sim Modular Architecture & Facade Compatibility', () => {
  after(async () => {
    state.noflyZones = originalZones;
    await drainDatabase();
    await pool.end();
  });

  it('preserves all expected facade exports and shares the single state container', () => {
    assert.deepEqual(Object.keys(sim).sort(), [...EXPECTED_EXPORTS].sort());
    assert.strictEqual(sim.state, state);
    assert.strictEqual(sim.planSafePath, pathfinding.planSafePath);
    assert.strictEqual(sim.snapshot, persistence.snapshot);
    assert.strictEqual(sim.setMergeRules, persistence.setMergeRules);
  });

  it('updates global fleetPolicy battery return, threshold, and cruise speed modes', () => {
    const prev = { ...state.fleetPolicy };
    try {
      const r1 = sim.setFleetPolicy({ autoLowBatteryReturn: false, lowBatteryThresholdPct: 20, cruiseSpeedMode: 'fast', returnHomeAfterDelivery: true });
      assert.equal(r1.ok, true);
      assert.equal(r1.fleetPolicy.autoLowBatteryReturn, false);
      assert.equal(r1.fleetPolicy.lowBatteryThresholdPct, 20);
      assert.equal(r1.fleetPolicy.returnHomeAfterDelivery, true);
      assert.equal(r1.cruiseMps, 15);
      const r2 = sim.setFleetPolicy({ cruiseSpeedMode: 'eco' });
      assert.equal(r2.cruiseMps, 9);
    } finally {
      Object.assign(state.fleetPolicy, prev);
    }
  });

  it('supports manageZone add/toggle/update/remove and leg trajectory math without DB side effects', async () => {
    state.noflyZones = [];
    const added = await sim.manageZone('add', {
      name: 'Test Polygon Zone',
      polygon: [
        { lon: 106.009, lat: 31.471 },
        { lon: 106.011, lat: 31.471 },
        { lon: 106.011, lat: 31.473 },
      ],
    }, { persist: false });
    assert.equal(added.ok, true);
    assert.equal(added.zone.shape, 'polygon');
    assert.equal(state.noflyZones.length, 1);

    const toggled = await sim.manageZone('toggle', { id: added.zone.id }, { persist: false });
    assert.equal(toggled.zone.active, false);

    const updated = await sim.manageZone('update', { id: added.zone.id, name: 'Renamed Zone' }, { persist: false });
    assert.equal(updated.zone.name, 'Renamed Zone');

    const removed = await sim.manageZone('remove', { id: added.zone.id }, { persist: false });
    assert.equal(removed.ok, true);
    assert.equal(state.noflyZones.length, 0);

    const drone = { lon: 106.005, lat: 31.472, alt: 0, speedCur: 0 };
    pathfinding.setupLeg(drone, { lon: 106.005, lat: 31.472 }, { lon: 106.015, lat: 31.472 }, 20);
    assert.ok(drone.legM > 800);
    const mid = pathfinding.legPoint(drone, 0.5);
    assert.ok(mid.lon > 106.005 && mid.lon < 106.015);
    assert.ok(pathfinding.legAlt(drone, 0.5) >= 20);
  });

  it('supports explicit target port selection in droneCommand reroute and rejects unknown ports', async () => {
    const prevPorts = new Map(state.ports);
    const prevDrones = new Map(state.drones);
    try {
      state.noflyZones = [];
      const p4 = { id: 'P04', name: '彭城镇场镇', lon: 106.013346, lat: 31.464543, role: 'daily' };
      const p5 = { id: 'P05', name: '五谷台村驿站', lon: 106.009483, lat: 31.469302, role: 'daily' };
      const p10 = { id: 'P10', name: '王家山中继台', lon: 105.998111, lat: 31.473328, role: 'standby' };
      state.ports = new Map([[p4.id, p4], [p5.id, p5], [p10.id, p10]]);
      const d = {
        id: 'D99', model: 'DJI T100S', phase: 'idle', stage: null,
        lon: p4.lon, lat: p4.lat, alt: 0, battery: 95,
        home: p4, parkPort: p4, fromId: null, toId: null, from: null, to: null,
        manual: false, manualHolder: null, paused: false,
      };
      state.drones = new Map([[d.id, d]]);

      const res = await sim.droneCommand('D99', 'reroute', { source: 'B', toPort: 'P05' });
      assert.equal(res.ok, true);
      assert.equal(res.toPort, 'P05');
      assert.equal(res.phase, 'returning');
      assert.equal(d.toId, 'P05');
      assert.equal(d.parkPort.id, 'P05');
      assert.ok(Array.isArray(d.waypoints) && d.waypoints.length >= 2);
      assert.ok(d.legM > 500);

      // 飞行中改航应保持当前高度与航向连续，不瞬跳 180°
      d.alt = 58;
      d.heading = 15;
      d.simSpeedCur = 12;
      const midRes = await sim.droneCommand('D99', 'reroute', { source: 'B', toPort: 'P04' });
      assert.equal(midRes.ok, true);
      assert.equal(d.toId, 'P04');
      assert.equal(d.midAirReroute, true);
      assert.equal(d.heading, 15);
      assert.equal(d.altStart, 58);

      await assert.rejects(
        () => sim.droneCommand('D99', 'reroute', { source: 'B', toPort: 'P10' }),
        { statusCode: 400 }
      );
      await assert.rejects(
        () => sim.droneCommand('D99', 'reroute', { source: 'B', toPort: 'P999' }),
        { statusCode: 400 }
      );
    } finally {
      state.ports = prevPorts;
      state.drones = prevDrones;
    }
  });

  it('builds a valid snapshot object matching downstream Three.js / API contract', () => {
    const snap = sim.snapshot();
    assert.equal(typeof snap.ts, 'number');
    assert.equal(typeof snap.timeScale, 'number');
    assert.equal(typeof snap.cruiseMps, 'number');
    assert.ok(Array.isArray(snap.drones));
    assert.ok(Array.isArray(snap.orders));
    assert.ok(Array.isArray(snap.noflyZones));
    assert.ok(Array.isArray(snap.alerts));
    assert.ok(snap.orderStats && typeof snap.orderStats.total === 'number');
    assert.ok(snap.matchMetrics && typeof snap.matchMetrics.avgElapsedMs === 'number');
  });
});
