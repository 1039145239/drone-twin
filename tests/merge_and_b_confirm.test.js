const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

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
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function login(username, password) {
  const res = await apiFetch('/api/admin/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(res.status, 200, `login failed for ${username}`);
  const match = (res.headers.get('set-cookie') || '').match(/dt_admin_sid=([^;]+)/);
  assert.ok(match, 'missing session cookie');
  return `dt_admin_sid=${match[1]}`;
}

describe('D岗确认接单修复 & C岗顺路合并/散单拼满载 & 导入建档', () => {
  const createdCookies = [];

  after(async () => {
    for (const cookie of createdCookies) {
      await apiFetch('/api/admin/auth/logout', { method: 'POST', headers: { Cookie: cookie } }).catch(() => {});
    }
  });

  it('D岗确认接单 /api/b/confirm 正常放行且跨角色冒充返回403而非500', async () => {
    const adminCookie = await login('admin', 'admin123');
    const bCookie = await login('role_d', 'demo123');
    const cCookie = await login('role_c', 'demo123');
    const opened = await apiFetch('/api/orders/open-pool', { method: 'POST', headers: { Cookie: cCookie }, body: { command: 'pool open' } });
    assert.equal(opened.data.message, '订单池已通');
    createdCookies.push(adminCookie, bCookie, cCookie);

    const created = await apiFetch('/api/orders/new', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: {
        from_port: 'P04',
        to_port: 'P05',
        weight_kg: 5,
        serviceType: 'downlink',
        cargoName: '种子',
        hold: true,
      },
    });
    assert.equal(created.status, 200);
    const oid = created.data.order.id;

    // 选择一个符合条件的候选机以 confirm_b 模式派单
    const pick = (created.data.candidates || []).find((c) => !c.reject || c.businessOverrideEligible);
    assert.ok(pick, 'expected at least one dispatchable candidate');
    const disp = await apiFetch('/api/orders/dispatch', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: {
        orderId: oid,
        droneId: pick.drone,
        mode: 'confirm_b',
        businessOverride: Boolean(pick.reject),
      },
    });
    assert.equal(disp.status, 200, JSON.stringify(disp.data));

    const snap = await apiFetch('/api/snapshot', { headers: { Cookie: bCookie } });
    const bo = (snap.data.awaitingBOrders || []).find((x) => x.id === oid);
    assert.ok(bo, 'order should appear in awaitingBOrders');

    // role_d 冒充 actor=C 应返回 403，而不是 500
    const forged = await apiFetch('/api/b/confirm', {
      method: 'POST',
      headers: { Cookie: bCookie },
      body: { orderId: bo.id, taskId: bo.taskId, actor: 'C' },
    });
    assert.equal(forged.status, 403);

    // role_d 正常确认接单应返回 200
    const okConfirm = await apiFetch('/api/b/confirm', {
      method: 'POST',
      headers: { Cookie: bCookie },
      body: { orderId: bo.id, taskId: bo.taskId, actor: 'B' },
    });
    assert.equal(okConfirm.status, 200, JSON.stringify(okConfirm.data));
    assert.equal(okConfirm.data.ok, true);
    assert.equal(okConfirm.data.bConfirmed, true);
  });

  it('C岗导入A岗建档接口 /api/c/import-ledger 与智能合单/散单拼满载识别及执行正常', async () => {
    const bCookie = await login('role_d', 'demo123');
    const cCookie = await login('role_c', 'demo123');
    const opened = await apiFetch('/api/orders/open-pool', { method: 'POST', headers: { Cookie: cCookie }, body: { command: 'pool open' } });
    assert.equal(opened.data.message, '订单池已通');
    createdCookies.push(bCookie, cCookie);

    const bDeny = await apiFetch('/api/c/import-ledger', { headers: { Cookie: bCookie } });
    assert.equal(bDeny.status, 403);

    const ledger = await apiFetch('/api/c/import-ledger', { headers: { Cookie: cCookie } });
    assert.equal(ledger.status, 200);
    assert.equal(ledger.data.ok, true);
    assert.ok(Array.isArray(ledger.data.devices) && ledger.data.devices.length >= 10);

    // 创建一笔植保巡田 + 一笔同终点顺路下行包裹，验证场景 A 顺路合并识别
    const patrolRes = await apiFetch('/api/orders/new', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: {
        from_port: 'P04',
        to_port: 'P05',
        weight_kg: 12,
        source: 'c_demo',
        serviceType: 'patrol',
        cargoName: '果园病虫害巡检',
        hold: true,
      },
    });
    assert.equal(patrolRes.status, 200);
    assert.equal(patrolRes.data.order.extra.operationRadiusKm, 10);
    const invalid = await apiFetch('/api/orders/merge-config', {
      method: 'POST', headers: { Cookie: cCookie }, body: { proximityM: 600, minBatteryPct: 5 },
    });
    assert.equal(invalid.status, 400);

    const parcelRes = await apiFetch('/api/orders/new', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: {
        from_port: 'P04',
        to_port: 'P05',
        weight_kg: 5,
        serviceType: 'downlink',
        cargoName: '种子',
        hold: true,
      },
    });
    assert.equal(parcelRes.status, 200);

    const cfg = await apiFetch('/api/orders/merge-config', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: { proximityM: 600 },
    });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.data.proximityM, 600);

    const sug = await apiFetch('/api/orders/merge-suggestions', { headers: { Cookie: cCookie } });
    assert.equal(sug.status, 200);
    assert.ok(Array.isArray(sug.data.suggestions) && sug.data.suggestions.length > 0, 'expected merge suggestions');
    // The list is capped at six. Resolve this test's group even when older orders rank higher.
    const snapshot = await apiFetch('/api/snapshot', { headers: { Cookie: cCookie } });
    const group = snapshot.data.mergeGroups.find(g =>
      g.ids.length === 2 && g.ids.includes(patrolRes.data.order.id) && g.ids.includes(parcelRes.data.order.id));
    assert.ok(group, 'expected a suggestion for the patrol and parcel created by this test');
    const check = key => apiFetch('/api/orders/merge-suggestions?pairKey=' + encodeURIComponent(key), { headers: { Cookie: cCookie } });
    const piggy = (await check(group.pairKey)).data.item;
    assert.equal(piggy.pairKey, group.pairKey);
    assert.equal(piggy.mergeType, 'pre_work_piggyback');
    assert.equal((await check('stale-key')).status, 409);

    // 验证五道校验明细结构完整
    assert.ok(Object.keys(piggy.checks || {}).length === 5);

    if (piggy.canMerge) {
      const exec = await apiFetch('/api/orders/merge-dispatch', {
        method: 'POST',
        headers: { Cookie: cCookie },
        body: {
          pairKey:piggy.pairKey,
          primaryOrderId: piggy.primaryOrder?.id || null,
          secondaryOrderId: piggy.secondaryOrder.id,
          droneId: piggy.droneId,
          mergeType: piggy.mergeType,
          mode: 'auto',
        },
      });
      assert.equal(exec.status, 200, JSON.stringify(exec.data));
      assert.equal(exec.data.ok, true);
    }

    // 还原默认就近阈值 500m
    await apiFetch('/api/orders/merge-config', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: { proximityM: 500 },
    });
  });
});
