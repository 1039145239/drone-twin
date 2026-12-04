const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { query, pool } = require('../server/db');
const sim = require('../server/sim');
const { state } = require('../server/sim/state');
const { loadZones } = require('../server/sim/persistence');

const API_BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5180';

async function apiFetch(path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

async function loginRoleD() {
  const res = await apiFetch('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'role_d', password: 'demo123' },
  });
  assert.equal(res.status, 200);
  const match = (res.headers.get('set-cookie') || '').match(/dt_admin_sid=([^;]+)/);
  assert.ok(match);
  return `dt_admin_sid=${match[1]}`;
}

describe('NFZ Persistence to MySQL zone Table', () => {
  const createdIds = [];
  const auditTargets = [];
  let cookieD = null;
  const originalZones = state.noflyZones.map((z) => ({
    ...z,
    ...(Array.isArray(z.polygon) ? { polygon: z.polygon.map((p) => ({ ...p })) } : {}),
  }));

  after(async () => {
    for (const id of createdIds) {
      await query("DELETE FROM zone WHERE id = ? AND kind = 'no_fly'", [id]).catch(() => {});
    }
    for (const target of auditTargets) {
      await query("DELETE FROM audit_log WHERE action_type = 'zone_manage' AND target_id = ?", [target]).catch(() => {});
    }
    if (cookieD) {
      await apiFetch('/api/admin/auth/logout', {
        method: 'POST',
        headers: { Cookie: cookieD },
        body: {},
      }).catch(() => {});
    }
    state.noflyZones = originalZones;
    await pool.end();
  });

  it('persists polygon and circle NFZs to zone table and restores them via loadZones without touching hidden Z01', async () => {
    await loadZones({ force: true });

    const polyInput = [
      { lon: 106.0082, lat: 31.4711 },
      { lon: 106.0108, lat: 31.4711 },
      { lon: 106.0112, lat: 31.4732 },
      { lon: 106.0085, lat: 31.4734 },
    ];
    const polyAdd = await sim.manageZone('add', {
      name: '测试多边形持久化',
      polygon: polyInput,
      altMinM: 15,
      altMaxM: 220,
    });
    createdIds.push(polyAdd.zone.id);
    assert.equal(polyAdd.ok, true);
    assert.equal(polyAdd.zone.shape, 'polygon');

    const cirAdd = await sim.manageZone('add', {
      name: '测试圆形持久化',
      lon: 106.0142,
      lat: 31.4688,
      radiusM: 195,
    });
    createdIds.push(cirAdd.zone.id);
    assert.equal(cirAdd.ok, true);
    assert.equal(cirAdd.zone.shape, 'circle');

    // Toggle circle to inactive and update polygon name
    await sim.manageZone('toggle', { id: cirAdd.zone.id });
    await sim.manageZone('update', { id: polyAdd.zone.id, name: '多边形已改名' });

    // Verify DB rows directly
    const dbRows = await query('SELECT id, name, kind, geometry, alt_min_m, alt_max_m, extra FROM zone WHERE id IN (?, ?) ORDER BY id', [
      polyAdd.zone.id,
      cirAdd.zone.id,
    ]);
    assert.equal(dbRows.length, 2);

    // Wipe in-memory zones and reload from MySQL (simulating backend restart)
    state.noflyZones = [];
    await loadZones({ force: true });

    const restoredPoly = state.noflyZones.find((z) => z.id === polyAdd.zone.id);
    assert.ok(restoredPoly, 'polygon NFZ must be restored from MySQL');
    assert.equal(restoredPoly.name, '多边形已改名');
    assert.equal(restoredPoly.shape, 'polygon');
    assert.equal(restoredPoly.active, true);
    assert.equal(restoredPoly.altMinM, 15);
    assert.equal(restoredPoly.altMaxM, 220);
    assert.deepEqual(restoredPoly.polygon, polyInput);

    const restoredCir = state.noflyZones.find((z) => z.id === cirAdd.zone.id);
    assert.ok(restoredCir, 'circle NFZ must be restored from MySQL');
    assert.equal(restoredCir.shape, 'circle');
    assert.equal(restoredCir.active, false);
    assert.equal(restoredCir.radiusM, 195);

    // Hidden runway Z01 must remain untouched in DB and excluded from active runtime zones
    assert.equal(state.noflyZones.some((z) => z.id === 'Z01'), false);
    const [z01] = await query('SELECT id, extra FROM zone WHERE id = ?', ['Z01']);
    assert.ok(z01, 'Z01 runway record must remain in zone table');

    // Remove test zones and confirm DB deletion
    await sim.manageZone('remove', { id: polyAdd.zone.id });
    await sim.manageZone('remove', { id: cirAdd.zone.id });
    const afterDel = await query('SELECT id FROM zone WHERE id IN (?, ?)', [polyAdd.zone.id, cirAdd.zone.id]);
    assert.equal(afterDel.length, 0);
  });

  it('persists HTTP /api/zones/add -> toggle -> update -> remove end-to-end as role_d', async () => {
    cookieD = await loginRoleD();

    const addRes = await apiFetch('/api/zones/add', {
      method: 'POST',
      headers: { Cookie: cookieD },
      body: {
        name: 'HTTP手绘多边形',
        polygon: [
          { lon: 106.007, lat: 31.470 },
          { lon: 106.009, lat: 31.470 },
          { lon: 106.008, lat: 31.472 },
        ],
      },
    });
    assert.equal(addRes.status, 200);
    const zoneId = addRes.data.zone.id;
    createdIds.push(zoneId);
    auditTargets.push(zoneId, '');

    const [rowAfterAdd] = await query('SELECT id, name, geometry, extra FROM zone WHERE id = ?', [zoneId]);
    assert.ok(rowAfterAdd, 'expected zone row in DB immediately after POST /api/zones/add');
    assert.equal(rowAfterAdd.name, 'HTTP手绘多边形');

    const toggleRes = await apiFetch('/api/zones/toggle', {
      method: 'POST',
      headers: { Cookie: cookieD },
      body: { id: zoneId },
    });
    assert.equal(toggleRes.status, 200);
    assert.equal(toggleRes.data.zone.active, false);

    const updateRes = await apiFetch('/api/zones/update', {
      method: 'POST',
      headers: { Cookie: cookieD },
      body: { id: zoneId, name: 'HTTP多边形更新' },
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.data.zone.name, 'HTTP多边形更新');

    const [rowAfterUpdate] = await query('SELECT name, extra FROM zone WHERE id = ?', [zoneId]);
    assert.equal(rowAfterUpdate.name, 'HTTP多边形更新');
    const extraObj = typeof rowAfterUpdate.extra === 'string' ? JSON.parse(rowAfterUpdate.extra) : rowAfterUpdate.extra;
    assert.equal(extraObj.active, false);

    const removeRes = await apiFetch('/api/zones/remove', {
      method: 'POST',
      headers: { Cookie: cookieD },
      body: { id: zoneId },
    });
    assert.equal(removeRes.status, 200);

    const rowsAfterRemove = await query('SELECT id FROM zone WHERE id = ?', [zoneId]);
    assert.equal(rowsAfterRemove.length, 0);
  });
});
