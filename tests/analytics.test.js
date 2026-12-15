const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { query, pool } = require('../server/db');
const { calcCostModel, getFullAnalytics } = require('../server/analytics');
const { DEFAULT_MODEL_COSTS, calcDroneDynamicCost, resolveModelCostParam } = require('../server/model_costs');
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

  it('calculates equipment depreciation and all batteries across the annual sortie plan', () => {
    const base = calcCostModel();
    assert.equal(base.param.amort_years, 5);
    assert.equal(base.param.battery_count, 4);
    assert.equal(base.insuranceYear, 1200);
    assert.equal(base.pilotYear, 20000);
    assert.equal(base.depreciation, 13600);
    assert.equal(base.perTripBattery, 76);
    assert.equal(base.annualBattery, 13680);
    assert.equal(base.fixedTotal, 48480);
    assert.equal(base.perTripCost, 269.33);

    const adjusted = calcCostModel({ ...base.param, amort_years: 4, battery_count: 6, insurance_year: 0, pilot_year: 0 }, {
      batteryDeltaPct: 10, dailySorties: 2,
    });
    assert.equal(adjusted.depreciation, 17000);
    assert.equal(adjusted.perTripBattery, 125.4);
    assert.equal(adjusted.annualBattery, 91542);
    assert.equal(adjusted.fixedTotal, 108542);
    assert.equal(adjusted.perTripCost, 148.69);
  });

  it('computes per-model dynamic drone cost starting from 0 real sorties across T100S, FlyCart 30, and XAG P150', () => {
    const t100 = calcDroneDynamicCost(resolveModelCostParam('DJI T100S'), 0);
    // 设备年折旧 9800 + 保险 1000 + 维修 18000 + 电池年损耗 (5200*2/5 = 2080) = 30880
    assert.equal(t100.depreciation, 9800);
    assert.equal(t100.annualBattery, 2080);
    assert.equal(t100.annualFixed, 30880);
    assert.equal(t100.annualTotalCost, 30880);
    assert.equal(t100.annualBatteryDiff, 0);
    assert.equal(t100.perTripCost, null);
    assert.equal(t100.nextSortieCost, 30880);

    const t100After100 = calcDroneDynamicCost(resolveModelCostParam('DJI T100S'), 100);
    assert.equal(t100After100.annualBattery, 2080);
    assert.equal(t100After100.annualTotalCost, 30880);
    assert.equal(t100After100.perTripCost, 308.8);

    const fc30 = calcDroneDynamicCost(resolveModelCostParam('DJI FlyCart30'), 0);
    // 25000 + 2200 + 22000 + (7200*2/5 = 2880) = 52080
    assert.equal(fc30.depreciation, 25000);
    assert.equal(fc30.annualBattery, 2880);
    assert.equal(fc30.annualFixed, 52080);
    assert.equal(fc30.nextSortieCost, 52080);

    const p150 = calcDroneDynamicCost(resolveModelCostParam('XAG P150'), 0);
    // 8800 + 900 + 17000 + (4800*2/5 = 1920) = 28620
    assert.equal(p150.depreciation, 8800);
    assert.equal(p150.annualBattery, 1920);
    assert.equal(p150.annualFixed, 28620);
    assert.equal(p150.nextSortieCost, 28620);
    assert.equal(DEFAULT_MODEL_COSTS.length, 3);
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
    assert.ok(Number.isFinite(an.platformAvgUnitCost));
    assert.ok(an.liComparison && Number.isFinite(an.liComparison.liPerTripCost) && Number.isFinite(an.liComparison.platformPerTripCost));
    assert.ok(Number.isFinite(an.breakeven));
    assert.ok(an.monthlySummary && typeof an.monthlySummary === 'object');
    assert.ok(an.platformAnnualSummary && Number.isFinite(an.platformAnnualSummary.totalCost));
    assert.ok(Array.isArray(an.modelCosts) && an.modelCosts.length >= 3);
    assert.ok(Array.isArray(an.droneEconomics) && an.droneEconomics.length > 0);
    const sumDroneCosts = Number(an.droneEconomics.reduce((s, d) => s + d.annualTotalCost, 0).toFixed(2));
    assert.equal(an.platformAnnualSummary.totalCost, sumDroneCosts);
    assert.equal(
      an.platformAnnualSummary.totalProfit,
      Number((an.platformAnnualSummary.totalRevenue - an.platformAnnualSummary.totalCost).toFixed(2))
    );
    assert.ok(Array.isArray(an.villageStats) && an.villageStats.length === villages.length);
    assert.ok(Array.isArray(an.compare?.daily) && an.compare.daily.length === 7);
    assert.ok(Array.isArray(an.compare?.weekly) && an.compare.weekly.length === 4);
    for (const pt of [...an.compare.daily, ...an.compare.weekly]) {
      assert.ok(Number.isFinite(pt.deliveredSorties));
      if (!pt.undatedSorties) {
        assert.ok(Number.isFinite(pt.actualCost));
        assert.ok(Number.isFinite(pt.liCost));
        assert.ok(Number.isFinite(pt.liProfit));
      }
    }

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

  it('persists the four editable cost parameters and recalculates base and sensitivity reports', async () => {
    cookieA ??= await loginRoleA();
    const get = async (path) => {
      const res = await fetch(`${API_BASE}${path}`, { headers: { Cookie: cookieA } });
      assert.equal(res.status, 200);
      return res.json();
    };
    const save = (body) => fetch(`${API_BASE}/api/cost/param`, {
      method: 'POST',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const { param: original } = await get('/api/cost');
    const edits = { amort_years: 4, battery_count: 6, insurance_year: 825.5, pilot_year: 0 };
    const restore = Object.fromEntries(Object.keys(edits).map((key) => [key, original[key]]));

    try {
      const invalid = await save({ amort_years: 0, battery_count: 1.5 });
      assert.equal(invalid.status, 400);
      assert.deepEqual((await invalid.json()).issues.map(({ field }) => field), ['body.amort_years', 'body.battery_count']);

      assert.equal((await save(edits)).status, 200);
      const { param, calc } = await get('/api/cost');
      for (const [field, value] of Object.entries(edits)) assert.equal(param[field], value);
      const report = await get('/api/a/analytics?batteryDeltaPct=10&dailySorties=2');
      const batteryCost = param.battery_price / param.battery_cycles * edits.battery_count;
      const annualCost = param.purchase_price / edits.amort_years + batteryCost * param.annual_trips + edits.insurance_year;
      assert.equal(report.perTripBattery, Number(batteryCost.toFixed(2)));
      assert.equal(report.fixedTotal, Number(annualCost.toFixed(2)));
      assert.equal(calc.perTrip, Number((annualCost / param.annual_trips).toFixed(2)));
      assert.equal(report.perTripCost, calc.perTrip);
      assert.equal(report.forC.perTripCost, report.platformAvgUnitCost);
      assert.equal(report.sensitivity.model.perTripBattery, Number((batteryCost * 1.1).toFixed(2)));
    } finally {
      assert.equal((await save(restore)).status, 200);
    }
  });

  it('reads and updates dedicated drone_model_cost rows via /api/a/model-costs', async () => {
    cookieA ??= await loginRoleA();
    const res = await fetch(`${API_BASE}/api/a/model-costs`, { headers: { Cookie: cookieA } });
    assert.equal(res.status, 200);
    const { models } = await res.json();
    const p150 = models.find((m) => m.model === 'XAG P150');
    assert.ok(p150);
    assert.equal(p150.purchase_price, 44000);
    assert.equal(p150.annualFixed, 28620);
    assert.equal(p150.annualBattery, 1920);
    assert.equal(p150.perTripBattery, 32);

    try {
      const upd = await fetch(`${API_BASE}/api/a/model-costs`, {
        method: 'POST',
        headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'XAG P150', purchase_price: 45000, insurance_year: 1100 }),
      });
      assert.equal(upd.status, 200);
      const updated = await upd.json();
      assert.equal(updated.ok, true);
      assert.equal(updated.model.depreciation, 9000);
      assert.equal(updated.model.annualBattery, 1920);
      assert.equal(updated.model.annualFixed, 29020);
    } finally {
      await fetch(`${API_BASE}/api/a/model-costs`, {
        method: 'POST',
        headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'XAG P150',
          purchase_price: p150.purchase_price,
          insurance_year: p150.insurance_year,
        }),
      });
    }
  });
});
