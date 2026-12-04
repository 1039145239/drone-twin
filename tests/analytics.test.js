const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { query, pool } = require('../server/db');
const { getFullAnalytics } = require('../server/analytics');
const { dayKey, getPortsMap, getBillingOrders, summarizeOrderMonth } = require('../server/order_reporting');

const API_BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5180';

async function loginRoleA() {
  const res = await fetch(`${API_BASE}/api/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'role_a', password: 'demo123' }),
  });
  assert.equal(res.status, 200);
  const match = (res.headers.get('set-cookie') || '').match(/dt_admin_sid=([^;]+)/);
  assert.ok(match);
  return `dt_admin_sid=${match[1]}`;
}

describe('Monthly Analytics & Village Drilldown Consistency', () => {
  let cookieA = null;

  after(async () => {
    if (cookieA) {
      await fetch(`${API_BASE}/api/admin/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => {});
    }
    await pool.end();
  });

  it('matches getFullAnalytics monthly and village drilldown totals against order_reporting ledger', async () => {
    const portById = await getPortsMap(query);
    const orders = await getBillingOrders(query, portById);
    const villages = await query('SELECT id, name, lon, lat, level FROM village');
    const today = dayKey(new Date());
    const expectedMonth = summarizeOrderMonth(orders, today);

    const an = await getFullAnalytics({ query, simState: { drones: new Map(), profiles: new Map() } });

    assert.ok(Array.isArray(an.costBreakdown) && an.costBreakdown.length === 4);
    assert.ok(Number.isFinite(an.fixedTotal));
    assert.ok(Number.isFinite(an.perTripCost));
    assert.ok(Number.isFinite(an.breakeven));
    assert.ok(an.monthlySummary && typeof an.monthlySummary === 'object');
    assert.ok(Array.isArray(an.villageStats) && an.villageStats.length === villages.length);
    assert.ok(Array.isArray(an.compare?.daily) && an.compare.daily.length === 7);
    assert.ok(Array.isArray(an.compare?.weekly) && an.compare.weekly.length === 4);

    // Monthly summary must match summarizeOrderMonth exactly
    assert.equal(an.monthlySummary.orders, expectedMonth.orders);
    assert.equal(an.monthlySummary.delivered, expectedMonth.delivered);
    assert.equal(an.monthlySummary.deliveredSorties, expectedMonth.deliveredSorties);
    assert.equal(an.monthlySummary.receivable, expectedMonth.receivable);
    assert.equal(an.monthlySummary.settledRevenue, expectedMonth.settledRevenue);
    assert.equal(an.monthlySummary.cashReceived, expectedMonth.cashReceived);
    assert.equal(an.monthlySummary.pendingAmount, expectedMonth.pendingAmount);

    // Village drilldown sum of orders/receivable/settledRevenue matches orders mapped to villages
    const villageIds = new Set(villages.map((v) => v.id));
    let mappedReceivable = 0;
    let mappedSettled = 0;
    let mappedOrders = 0;
    for (const v of an.villageStats) {
      assert.ok(Number.isFinite(v.orders));
      assert.ok(Number.isFinite(v.revenue));
      assert.ok(Number.isFinite(v.settledRevenue));
      assert.ok(Number.isFinite(v.cost));
      mappedOrders += v.orders;
      mappedReceivable += v.revenue;
      mappedSettled += v.settledRevenue;
    }

    const ordersInVillages = orders.filter((order) => {
      const dest = portById.get(order.to_port);
      const source = portById.get(order.from_port);
      return [dest?.village_id, source?.village_id].some((id) => villageIds.has(id));
    });
    const expectedMapped = summarizeOrderMonth(ordersInVillages, today);
    assert.equal(mappedOrders, expectedMapped.orders);
    assert.equal(Number(mappedReceivable.toFixed(2)), expectedMapped.receivable);
    assert.equal(Number(mappedSettled.toFixed(2)), expectedMapped.settledRevenue);
  });

  it('returns consistent analytics payload from GET /api/a/analytics with sensitivity overrides', async () => {
    cookieA = await loginRoleA();

    const baseRes = await fetch(`${API_BASE}/api/a/analytics`, { headers: { Cookie: cookieA } });
    assert.equal(baseRes.status, 200);
    const base = await baseRes.json();

    const sensRes = await fetch(`${API_BASE}/api/a/analytics?unitPrice=300&dailySorties=12`, {
      headers: { Cookie: cookieA },
    });
    assert.equal(sensRes.status, 200);
    const sens = await sensRes.json();

    assert.equal(sens.fixedTotal, base.fixedTotal);
    assert.equal(sens.perTripCost, base.perTripCost);
    assert.equal(sens.villageStats.length, base.villageStats.length);
    assert.ok(Number.isFinite(sens.monthlySummary.orders));
    assert.ok(Number.isFinite(sens.monthlySummary.settledRevenue));
    assert.equal(sens.sensitivity.model.revenueTrip, 300);
    assert.ok(Number.isFinite(sens.sensitivity.model.perTripCost));
  });
});
