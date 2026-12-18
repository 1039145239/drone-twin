const { describe, it, after, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { query, pool } = require('../server/db');
const { calcSettlementDetail, orderQuote, allocateSortieRevenue } = require('../server/order_pricing');
const { getPortsMap, getBillingOrders, orderFinancialState } = require('../server/order_reporting');
const { syncFarmerCreditState } = require('../server/miniapp_credit');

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

async function loginAdmin(username, password) {
  const res = await apiFetch('/api/admin/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(res.status, 200);
  const match = (res.headers.get('set-cookie') || '').match(/dt_admin_sid=([^;]+)/);
  assert.ok(match);
  return `dt_admin_sid=${match[1]}`;
}

async function loginMiniapp(phone, password) {
  const res = await apiFetch('/api/miniapp/auth/login', {
    method: 'POST',
    body: { phone, password },
  });
  assert.equal(res.status, 200);
  return res.data.token;
}

describe('Order Pricing, Dispatch Scoring & Settlement Lifecycle', () => {
  const cleanupOrderIds = [];
  const heldOrders = new Map();
  const cleanupAuditTargets = [];
  const adminCookies = [];
  before(async () => {
    const cookie = await loginAdmin('role_c', 'demo123');
    adminCookies.push(cookie);
    const opened = await apiFetch('/api/orders/open-pool', { method: 'POST', headers: { Cookie: cookie }, body: { command: 'pool open' } });
    assert.equal(opened.status, 200);
  });
  const miniappTokens = [];

  after(async () => {
    // Remove held fixtures from the live suggestion pool before deleting their rows.
    for (const [orderId, cookie] of heldOrders) {
      const cancelled = await apiFetch('/api/orders/cancel', { method: 'POST', headers: { Cookie: cookie }, body: { orderId } });
      assert.equal(cancelled.status, 200);
      cleanupAuditTargets.push(orderId);
    }
    for (const orderId of cleanupOrderIds) {
      await query('DELETE FROM settlement WHERE order_id = ?', [orderId]).catch(() => {});
      await query('DELETE FROM miniapp_refund WHERE order_id = ?', [orderId]).catch(() => {});
      await query('DELETE FROM miniapp_payment WHERE order_id = ?', [orderId]).catch(() => {});
      await query('DELETE FROM dispatch_decision WHERE order_id = ?', [orderId]).catch(() => {});
      await query('DELETE FROM task WHERE order_id = ?', [orderId]).catch(() => {});
      await query('DELETE FROM delivery_order WHERE id = ?', [orderId]).catch(() => {});
    }
    for (const targetId of cleanupAuditTargets) {
      await query('DELETE FROM audit_log WHERE target_id = ?', [targetId]).catch(() => {});
    }
    await Promise.all(
      adminCookies.map((c) =>
        apiFetch('/api/admin/auth/logout', { method: 'POST', headers: { Cookie: c }, body: {} }).catch(() => {})
      )
    );
    await Promise.all(
      miniappTokens.map((t) =>
        apiFetch('/api/miniapp/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
          body: {},
        }).catch(() => {})
      )
    );
    await pool.end();
  });

  it('computes lift/spray/spread pricing and exact cent-level split allocation', () => {
    const portMap = new Map([
      ['P01', { id: 'P01', name: '起点', lon: 106.0, lat: 31.47 }],
      ['P02', { id: 'P02', name: '终点', lon: 106.0, lat: 31.47 }],
    ]);

    const lift = calcSettlementDetail(
      { from_port: 'P01', to_port: 'P02', weight_kg: 15, priority: 'normal', extra: { serviceType: 'lift', km: 5 } },
      portMap
    );
    // 50 + (15-5)*5 + (5-3)*7 = 50 + 50 + 14 = 114
    assert.equal(lift.total, 114);
    assert.equal(lift.baseFee, 50);
    assert.equal(lift.weightFee, 50);
    assert.equal(lift.distFee, 14);

    const spray = calcSettlementDetail(
      { from_port: 'P01', to_port: 'P02', weight_kg: 30, priority: 'urgent', extra: { serviceType: 'spray', acreage: 10 } },
      portMap
    );
    // 30 + 10*14 + 25 = 195
    assert.equal(spray.total, 195);

    const quote = orderQuote({ from_port: 'P01', to_port: 'P02', weight_kg: 80, priority: 'urgent', extra: { serviceType: 'lift', km: 4.13 } }, portMap);
    const shares = allocateSortieRevenue(quote, [26.67, 26.67, 26.66]);
    assert.equal(shares.length, 3);
    const sum = Number(shares.reduce((s, v) => s + v, 0).toFixed(2));
    assert.equal(sum, quote);
  });

  it('creates an order via C-role API and returns candidate drone scoring', async () => {
    const cCookie = await loginAdmin('role_c', 'demo123');
    adminCookies.push(cCookie);

    const created = await apiFetch('/api/orders/new', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: {
        from_port: 'P04',
        to_port: 'P05',
        weight_kg: 18,
        priority: 'normal',
        serviceType: 'lift',
        hold: true,
      },
    });
    assert.equal(created.status, 200);
    assert.ok(created.data.order?.id, 'expected created order id');
    const orderId = created.data.order.id;
    cleanupOrderIds.push(orderId);
    heldOrders.set(orderId, cCookie);

    const scored = await apiFetch(`/api/orders/score?orderId=${encodeURIComponent(orderId)}`, {
      headers: { Cookie: cCookie },
    });
    assert.equal(scored.status, 200);
    assert.equal(scored.data.order.id, orderId);
    assert.ok(Array.isArray(scored.data.candidates) && scored.data.candidates.length > 0);
  });

  it('creates two linked held demo orders and defers candidate scoring until the second step', async () => {
    const cookie = adminCookies[0];
    const headers = { Cookie: cookie };
    const pair = await apiFetch('/api/orders/demo-pair', { method: 'POST', headers, body: {} });
    assert.equal(pair.status, 200);
    for (const o of pair.data.orders) {
      heldOrders.set(o.id, cookie);
      cleanupOrderIds.push(o.id);
      assert.equal(o.hold, true);
    }
    const [lift, parcel] = pair.data.orders;
    assert.deepEqual(pair.data.orders.map(o => o.extra.serviceType), ['lift', 'downlink']);
    assert.equal(lift.from_port, parcel.from_port);
    assert.equal(lift.to_port, parcel.to_port);
    assert.ok(lift.extra.batch);
    assert.equal(lift.extra.batch, parcel.extra.batch);
    const url = '/api/orders/score?orderId=' + lift.id;
    const gate = await apiFetch(url + '&phase=compliance', { headers });
    assert.equal(gate.data.complianceSummary.ok, true);
    assert.deepEqual(gate.data.candidates, []);
    const match = await apiFetch(url + '&phase=match', { headers });
    assert.ok(match.data.candidates.length);
    assert.ok(match.data.candidates.every(row => row.compliance.ok));
  });

  it('stores a generated demo order with its source and keeps it out of automatic dispatch', async () => {
    const cCookie = await loginAdmin('role_c', 'demo123');
    adminCookies.push(cCookie);
    const created = await apiFetch('/api/orders/new', {
      method: 'POST',
      headers: { Cookie: cCookie },
      body: { source: 'c_demo', hold: true, receiverName: '调度演练', receiverPhone: '—', cargoName: '模拟货物' },
    });
    assert.equal(created.status, 200);
    const order = created.data.order;
    cleanupOrderIds.push(order.id);
    heldOrders.set(order.id, cCookie);
    const [stored] = await query(`SELECT status, dispatch_hold, extra->>'$.source' AS source
      FROM delivery_order WHERE id=?`, [order.id]);
    assert.deepEqual(stored, { status: 'pending', dispatch_hold: 1, source: 'c_demo' });
    assert.equal((await query('SELECT id FROM task WHERE order_id=?', [order.id])).length, 0);
  });

  it('completes miniapp order -> wechat payment -> confirm -> cancel & refund flow', async () => {
    const token = await loginMiniapp('18000006521', '123456');
    miniappTokens.push(token);

    const createRes = await apiFetch('/api/miniapp/order', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        fromPort: 'P04',
        toPort: 'P05',
        serviceType: 'lift',
        weightKg: 15,
        payMode: 'wechat',
        schedule: '明天 10:00-12:00',
      },
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.data.ok, true);
    const order = createRes.data.order;
    cleanupOrderIds.push(order.id);
    cleanupAuditTargets.push(order.id);
    assert.equal(order.paymentStatus, 'unpaid');

    const payRes = await apiFetch('/api/miniapp/order/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { orderId: order.id },
    });
    assert.equal(payRes.status, 200);
    assert.ok(payRes.data.paymentId, 'expected paymentId');

    const confirmRes = await apiFetch('/api/miniapp/payment/confirm', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { paymentId: payRes.data.paymentId },
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.data.ok, true);

    const cancelRes = await apiFetch('/api/miniapp/order/cancel', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { orderId: order.id },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.ok, true);
    assert.equal(cancelRes.data.cancelledCount, 1);

    const portMap = await getPortsMap(query);
    const [billed] = await getBillingOrders(query, portMap, [order.id]);
    const fin = orderFinancialState(billed);
    assert.equal(fin.settlementStatus, 'cancelled');
    assert.equal(fin.refundStatus, 'succeeded');
    assert.equal(fin.receivedAmount, 0);
  });

  it('lets C cancel a paid pending order and records the operator and simulated refund once', async () => {
    const token = await loginMiniapp('18000006521', '123456');
    miniappTokens.push(token);
    const headers = { Authorization: `Bearer ${token}` };
    const created = await apiFetch('/api/miniapp/order', { method: 'POST', headers, body: {
      fromPort: 'P04', toPort: 'P05', serviceType: 'lift', weightKg: 15, payMode: 'wechat', schedule: '明天 10:00-12:00',
    } });
    assert.equal(created.status, 200);
    const orderId = created.data.order.id;
    cleanupOrderIds.push(orderId);
    cleanupAuditTargets.push(orderId);
    const payment = await apiFetch('/api/miniapp/order/pay', { method: 'POST', headers, body: { orderId } });
    assert.equal(payment.status, 200);
    const paid = await apiFetch('/api/miniapp/payment/confirm', {
      method: 'POST', headers, body: { paymentId: payment.data.paymentId },
    });
    assert.equal(paid.status, 200);

    const cancel = (Cookie) => apiFetch('/api/orders/cancel', { method: 'POST', headers: { Cookie }, body: { orderId } });
    const aCookie = await loginAdmin('role_a', 'demo123');
    const cCookie = await loginAdmin('role_c', 'demo123');
    adminCookies.push(aCookie, cCookie);
    assert.equal((await cancel(aCookie)).status, 403);
    const result = await cancel(cCookie);
    assert.equal(result.status, 200);
    assert.equal(result.data.cancelledCount, 1);
    assert.equal(result.data.refundStatus, 'succeeded');
    assert.equal(result.data.refundAmount, paid.data.amount);
    assert.deepEqual((await cancel(cCookie)).data, result.data);

    const [stored] = await query('SELECT status FROM delivery_order WHERE id=?', [orderId]);
    assert.equal(stored.status, 'cancelled');
    const audit = await query("SELECT actor, meta->>'$.operatorId' AS operatorId FROM audit_log WHERE target_id=? AND action_type='order_cancel'", [orderId]);
    assert.deepEqual(audit, [{ actor: 'C岗调度', operatorId: 'ADM-ROLE-C' }]);
  });

  it('settles a delivered order via B-role /api/settle and updates billing state consistently', async () => {
    const dCookie = await loginAdmin('role_b', 'demo123');
    adminCookies.push(dCookie);

    const orderId = 'OTEST' + randomUUID().replaceAll('-', '').slice(0, 12);
    const taskId = 'TTEST' + randomUUID().replaceAll('-', '').slice(0, 12);
    cleanupOrderIds.push(orderId);
    cleanupAuditTargets.push(orderId);

    const now = new Date();
    const depart = new Date(now.getTime() - 120000);
    const plannedArrive = new Date(now.getTime() + 60000);
    await query(
      `INSERT INTO delivery_order
       (id, priority, from_port, to_port, weight_kg, status, extra, confirm_status, dispatch_hold, dispatch_mode, created_at)
       VALUES (?, 'normal', 'P04', 'P05', 25, 'delivered', ?, 'confirmed', 0, 'auto', ?)`,
      [orderId, JSON.stringify({ source: 'c_manual', serviceType: 'lift', payMode: 'credit' }), depart]
    );
    await query(
      `INSERT INTO task (id, order_id, drone_id, status, planned_depart, planned_arrive, actual_depart, actual_arrive)
       VALUES (?, ?, 'D01', 'arrived', ?, ?, ?, ?)`,
      [taskId, orderId, depart, plannedArrive, depart, now]
    );

    const pendingRes = await apiFetch('/api/settle/pending', { headers: { Cookie: dCookie } });
    assert.equal(pendingRes.status, 200);
    assert.ok(pendingRes.data.orders.some((o) => o.id === orderId), 'expected test order in pending settlement list');

    const portMap = await getPortsMap(query);
    const [beforeBill] = await getBillingOrders(query, portMap, [orderId]);
    assert.equal(orderFinancialState(beforeBill).settlementStatus, 'pending');
    assert.ok(beforeBill.quote > 0);

    const settleRes = await apiFetch('/api/settle', {
      method: 'POST',
      headers: { Cookie: dCookie },
      body: { orderId, actor: 'TEST_D' },
    });
    assert.equal(settleRes.status, 200);
    assert.equal(settleRes.data.ok, true);
    assert.equal(settleRes.data.orderId, orderId);
    assert.equal(Number(settleRes.data.amount), beforeBill.quote);

    const [afterBill] = await getBillingOrders(query, portMap, [orderId]);
    const fin = orderFinancialState(afterBill);
    assert.equal(fin.settlementStatus, 'settled');
    assert.equal(fin.receivedAmount, beforeBill.quote);
    assert.equal(fin.outstandingAmount, 0);
  });

  it('shows a published transfer on the parent order even when only a later leg was diverted', async () => {
    const login = await apiFetch('/api/miniapp/auth/login', {
      method: 'POST', body: { phone: '18000006521', password: '123456' },
    });
    const { user, token } = login.data;
    miniappTokens.push(token);
    const headers = { Authorization: `Bearer ${token}` };
    const group = randomUUID().slice(0, 8);
    const master = 'OW' + group;
    for (const splitIdx of [1, 2, 3]) {
      const id = splitIdx === 1 ? master : master + '-' + splitIdx;
      const extra = { source: 'miniapp', userId: user.id, serviceType: 'lift', payMode: 'wechat',
        splitGroupId: group, splitIdx, totalSorties: 3, amount: 60 };
      if (splitIdx > 1) extra.landTransfer = { active: true, etaMinutes: splitIdx === 2 ? 35 : 20 };
      await query("INSERT INTO delivery_order (id, from_port, to_port, weight_kg, status, extra) VALUES (?, 'P04', 'P05', 20, 'pending', ?)",
        [id, JSON.stringify(extra)]);
      cleanupOrderIds.push(id);
    }
    const list = await apiFetch('/api/miniapp/orders', { headers });
    const detail = await apiFetch('/api/miniapp/order/track?id=' + master, { headers });
    for (const item of [list.data.orders.find(o => o.id === master), detail.data.order]) {
      assert.equal(item.status, 'land_transfer');
      assert.equal(item.landTransfer.etaMinutes, 35);
      assert.equal(item.canCancel, false);
    }
  });

  it('dates new and existing unpaid credit bills from the final confirmed delivery', async (t) => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
    const user = { id: `CREDIT-${suffix}`, certStatus: 'approved' };
    const splitOrder = `OS${suffix}`;
    const existingOrder = `OE${suffix}`;
    const paidOrder = `OP${suffix}`;
    const noArrivalOrder = `OU${suffix}`;
    const orderIds = [splitOrder, `${splitOrder}-2`, existingOrder, paidOrder, noArrivalOrder];
    cleanupOrderIds.push(...orderIds);
    t.after(async () => {
      await query('DELETE FROM farmer_credit_bill WHERE user_id=?', [user.id]);
      await query('DELETE FROM farmer_credit_profile WHERE user_id=?', [user.id]);
    });

    const dayMs = 24 * 60 * 60 * 1000;
    const recent = Math.floor(Date.now() / 1000) * 1000;
    const deliveryAt = new Date(recent - 10 * dayMs);
    const firstArrival = new Date(deliveryAt.getTime() - dayMs);
    const expectedDue = new Date(deliveryAt.getTime() + 7 * dayMs).toISOString();
    const baseExtra = { source: 'miniapp', serviceType: 'lift', userId: user.id, payMode: 'credit', amount: 120 };
    for (const [idx, id] of orderIds.entries()) {
      const extra = idx < 2 ? { ...baseExtra, splitGroupId: suffix, splitIdx: idx + 1, totalSorties: 2 } : baseExtra;
      await query("INSERT INTO delivery_order (id, from_port, to_port, weight_kg, status, extra) VALUES (?, 'P04', 'P05', 20, 'delivered', ?)",
        [id, JSON.stringify(extra)]);
      if (id === noArrivalOrder) continue;
      await query("INSERT INTO task (id, order_id, drone_id, status, actual_arrive) VALUES (?, ?, 'D01', 'arrived', ?)",
        [`TC${idx}${suffix}`, id, idx === 0 ? firstArrival : deliveryAt]);
    }
    await query("INSERT INTO task (id, order_id, drone_id, status) VALUES (?, ?, 'D01', 'aborted')", [`TA${suffix}`, splitOrder]);
    const storedDue = new Date(recent + 7 * dayMs);
    for (const [id, status] of [[existingOrder, 'unpaid'], [paidOrder, 'paid'], [noArrivalOrder, 'unpaid']]) {
      await query('INSERT INTO farmer_credit_bill (order_id, user_id, amount, due_at, status) VALUES (?, ?, 120, ?, ?)',
        [id, user.id, storedDue, status]);
    }

    const credit = await syncFarmerCreditState(query, user);
    assert.equal(credit.overdueCount, 2);
    assert.equal(credit.canCredit, false);
    assert.equal(credit.creditStatus, 'frozen');
    const bills = credit.bills.map(({ orderId, dueAt, status }) => ({ orderId, dueAt, status })).sort((a, b) => a.orderId.localeCompare(b.orderId));
    assert.deepEqual(bills, [
      { orderId: existingOrder, dueAt: expectedDue, status: 'overdue' },
      { orderId: paidOrder, dueAt: storedDue.toISOString(), status: 'paid' },
      { orderId: splitOrder, dueAt: expectedDue, status: 'overdue' },
      { orderId: noArrivalOrder, dueAt: storedDue.toISOString(), status: 'unpaid' },
    ]);
  });
});
