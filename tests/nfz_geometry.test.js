const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../server/db');
const sim = require('../server/sim');

const originalZones = sim.state.noflyZones.map((z) => ({
  ...z,
  ...(Array.isArray(z.polygon) ? { polygon: z.polygon.map((p) => ({ ...p })) } : {}),
}));

function assertPathDoesNotHitNoFly(path) {
  assert.ok(Array.isArray(path) && path.length >= 2, 'path must contain at least 2 waypoints');
  for (const pt of path) {
    assert.equal(
      sim.pointInActiveNoFly(pt.lat, pt.lon),
      null,
      `waypoint (${pt.lat}, ${pt.lon}) must not fall inside active NFZ`
    );
  }
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    assert.equal(
      sim.segmentHitsActiveNoFly(a.lat, a.lon, b.lat, b.lon),
      null,
      `segment ${i - 1}->${i} intersects active NFZ`
    );
  }
}

describe('No-Fly Zone Geometry & planSafePath', () => {
  beforeEach(() => {
    sim.state.noflyZones = [];
  });

  after(async () => {
    sim.state.noflyZones = originalZones;
    await pool.end();
  });

  it('plans a direct 2-point path when no active zone blocks the corridor', () => {
    sim.state.noflyZones = [
      { id: 'NFZ-INACTIVE', name: 'Inactive Circle', lon: 106.010, lat: 31.472, radiusM: 200, active: false },
    ];
    const start = { lon: 106.006, lat: 31.472 };
    const end = { lon: 106.014, lat: 31.472 };
    const plan = sim.planSafePath(start, end);

    assert.equal(plan.ok, true);
    assert.equal(plan.blocked, false);
    assert.equal(plan.detoured, false);
    assert.equal(plan.path.length, 2);
    assertPathDoesNotHitNoFly(plan.path);
  });

  it('detours around a circular no-fly zone without intersecting it', () => {
    sim.state.noflyZones = [
      { id: 'NFZ-CIR', name: 'Circle NFZ', lon: 106.010, lat: 31.472, radiusM: 180, active: true },
    ];
    const start = { lon: 106.005, lat: 31.472 };
    const end = { lon: 106.015, lat: 31.472 };
    const plan = sim.planSafePath(start, end);

    assert.equal(plan.ok, true);
    assert.equal(plan.blocked, false);
    assert.equal(plan.detoured, true);
    assert.ok(plan.path.length > 2, 'expected detour waypoints around circular NFZ');
    assertPathDoesNotHitNoFly(plan.path);
  });

  it('detours around a convex polygon no-fly zone without intersecting it', () => {
    sim.state.noflyZones = [
      {
        id: 'NFZ-POLY-CONVEX',
        name: 'Convex Polygon NFZ',
        shape: 'polygon',
        lon: 106.010,
        lat: 31.472,
        radiusM: 220,
        active: true,
        polygon: [
          { lon: 106.0088, lat: 31.4705 },
          { lon: 106.0112, lat: 31.4705 },
          { lon: 106.0112, lat: 31.4735 },
          { lon: 106.0088, lat: 31.4735 },
        ],
      },
    ];
    const start = { lon: 106.005, lat: 31.472 };
    const end = { lon: 106.015, lat: 31.472 };
    const plan = sim.planSafePath(start, end);

    assert.equal(plan.ok, true);
    assert.equal(plan.detoured, true);
    assert.ok(plan.path.length > 2);
    assertPathDoesNotHitNoFly(plan.path);
  });

  it('detours around a concave L-shaped polygon no-fly zone without cutting corners', () => {
    sim.state.noflyZones = [
      {
        id: 'NFZ-POLY-CONCAVE',
        name: 'Concave L Polygon NFZ',
        shape: 'polygon',
        lon: 106.010,
        lat: 31.472,
        radiusM: 260,
        active: true,
        polygon: [
          { lon: 106.0085, lat: 31.4702 },
          { lon: 106.0118, lat: 31.4702 },
          { lon: 106.0118, lat: 31.4714 },
          { lon: 106.0100, lat: 31.4714 },
          { lon: 106.0100, lat: 31.4738 },
          { lon: 106.0085, lat: 31.4738 },
        ],
      },
    ];
    const start = { lon: 106.005, lat: 31.4718 };
    const end = { lon: 106.015, lat: 31.4718 };
    const plan = sim.planSafePath(start, end);

    assert.equal(plan.ok, true);
    assert.equal(plan.detoured, true);
    assert.ok(plan.path.length > 2);
    assertPathDoesNotHitNoFly(plan.path);
  });

  it('blocks endpoints inside NFZ and respects allowStartInside safety margin option', () => {
    sim.state.noflyZones = [
      { id: 'NFZ-SAFE', name: 'Safety Zone', lon: 106.010, lat: 31.472, radiusM: 180, active: true },
    ];

    const inside = { lon: 106.010, lat: 31.472 };
    const outside = { lon: 106.015, lat: 31.472 };

    // Destination inside NFZ is always blocked
    const endBlocked = sim.planSafePath(outside, inside);
    assert.equal(endBlocked.ok, false);
    assert.equal(endBlocked.blocked, true);
    assert.equal(endBlocked.zone.id, 'NFZ-SAFE');

    // Start inside NFZ with allowStartInside: false is blocked
    const startBlocked = sim.planSafePath(inside, outside, { allowStartInside: false });
    assert.equal(startBlocked.ok, false);
    assert.equal(startBlocked.blocked, true);
    assert.equal(startBlocked.zone.id, 'NFZ-SAFE');

    // Manual/flight intrusion point detector catches point inside NFZ
    assert.equal(sim.pointInActiveNoFly(inside.lat, inside.lon)?.id, 'NFZ-SAFE');
    assert.equal(sim.pointInActiveNoFly(outside.lat, outside.lon), null);
  });
});
