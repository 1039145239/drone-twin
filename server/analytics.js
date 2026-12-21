/**
 * A / C / D 唯一同源成本与经营分析引擎
 * 禁止在不同界面各自算一套：A 岗分析、C 岗成本闸与后续 B 岗对账共用此模块。
 */

const { orderGroupKeySql, parseOrderExtra } = require('./order_fulfillment');
const { dayKey, shiftDay, getPortsMap, getBillingOrders, summarizeOrderPeriod, summarizeOrderMonth } = require('./order_reporting');
const { airspacePorts, serviceTypes } = require('./dispatch_policy');
const { profileFieldError } = require('../src/droneProfileFields.mjs');
const { readWeeklyRoster } = require('../src/weeklyRoster.mjs');
const {
  VARIABLE_COST_PER_SORTIE,
  VARIABLE_BATTERY_PER_SORTIE,
  loadModelCostMap,
  resolveModelCostParam,
  sortieWorkload,
  calcDroneDynamicCost,
} = require('./model_costs');
const { orderQuote } = require('./order_pricing');
const { planSafePath, haversine } = require('../shared/nofly_path.mjs');
const { DISTANCE_SCALE } = require('../shared/pricing.mjs');
const { FULL_BATTERY_RANGE_KM } = require('./sim/state');
const { AppError } = require('./lib/errors');

function calcCostModel(paramRow, overrides = {}) {
  const p = paramRow || {
    model: 'DJI T100S',
    purchase_price: 68000,
    amort_years: 5,
    battery_price: 5700,
    battery_count: 4,
    battery_cycles: 300,
    insurance_year: 1200,
    pilot_year: 20000,
    annual_trips: 180,
    revenue_trip: 260,
  };

  const purchasePrice = Number(p.purchase_price ?? 68000);
  const amortYears = Math.max(1, Number(p.amort_years || 5));
  const batteryDeltaPct = Number(overrides.batteryDeltaPct || 0);
  const baseBatteryPrice = Number(p.battery_price ?? 5700);
  const batteryPrice = baseBatteryPrice * (1 + batteryDeltaPct / 100);
  const batteryCount = Math.max(1, Number(p.battery_count || 4));
  const batteryCycles = Math.max(1, Number(p.battery_cycles || 300));
  const insuranceYear = Number(p.insurance_year ?? 1200);
  const pilotYear = Number(p.pilot_year ?? 20000);
  const trips = overrides.dailySorties != null
    ? Math.max(1, Math.round(Number(overrides.dailySorties) * 365))
    : Math.max(1, Number(p.annual_trips || 180));
  const revenueTrip = overrides.unitPrice != null
    ? Math.max(1, Number(overrides.unitPrice))
    : Number(p.revenue_trip || 260);

  const depreciation = purchasePrice / amortYears;
  const perTripBattery = batteryPrice / batteryCycles * batteryCount;
  const annualBattery = perTripBattery * trips;
  const fixedTotal = depreciation + annualBattery + insuranceYear + pilotYear;
  const perTripCost = fixedTotal / trips;
  const margin = revenueTrip - perTripCost;
  const breakeven = revenueTrip > 0 ? Math.ceil(fixedTotal / revenueTrip) : 0;
  const suggestedPriceRange = [Math.round(perTripCost * 1.15), Math.round(perTripCost * 1.45)];

  return {
    param: {
      model: p.model || 'DJI T100S',
      purchase_price: purchasePrice,
      amort_years: amortYears,
      battery_price: Number(batteryPrice.toFixed(2)),
      battery_count: batteryCount,
      battery_cycles: batteryCycles,
      insurance_year: insuranceYear,
      pilot_year: pilotYear,
      annual_trips: trips,
      revenue_trip: revenueTrip,
    },
    depreciation: Number(depreciation.toFixed(2)),
    perTripBattery: Number(perTripBattery.toFixed(2)),
    annualBattery: Number(annualBattery.toFixed(2)),
    insuranceYear,
    pilotYear,
    fixedTotal: Number(fixedTotal.toFixed(2)),
    perTripCost: Number(perTripCost.toFixed(2)),
    margin: Number(margin.toFixed(2)),
    breakeven,
    trips,
    revenueTrip,
    suggestedPriceRange,
  };
}

function checkProfileCompleteness(prof, ports) {
  const valid = (key) => !profileFieldError(key, typeof prof[key] === 'string' ? prof[key].trim() : prof[key]);
  const allowed = airspacePorts(prof.airspaceZone, ports);
  const checks = [
    ['飞手姓名', valid('pilotName')],
    ['飞手电话', valid('pilotPhone')],
    ['机型', valid('model')],
    ['最大载重', valid('maxPayloadKg')],
    ['作业半径', valid('radiusKm')],
    ['空域权限', allowed && (allowed === 'all' || !allowed.size || allowed.has(prof.homePort))],
    ['本周档期', readWeeklyRoster(prof.weeklySlots)],
    ['常驻起降点', ports.has(prof.homePort) && ports.get(prof.homePort).role !== 'standby'],
    ['服务类型', serviceTypes(prof.serviceTypes)],
    ['保险到期日', prof.insuranceExpiry?.trim() && valid('insuranceExpiry')],
    ['上次维保日期', prof.lastMaint?.trim() && valid('lastMaint')],
  ];
  const missing = checks.filter(([, complete]) => !complete).map(([label]) => label);
  const pct = Math.round(((checks.length - missing.length) / checks.length) * 100);
  return { pct, missing };
}

function computeMaintAdvice(simState, costModel) {
  const list = [];
  for (const prof of simState.profiles.values()) {
    const d = simState.drones.get(prof.droneId);
    const cycles = Number(prof.batteryCycles || 0);
    const health = Number(prof.healthScore || 95);
    const ratio = cycles / Math.max(1, costModel.param.battery_cycles || 300);
    if (ratio > 0.6 || health < 80 || d?.phase === 'fault') {
      list.push({
        droneId: prof.droneId,
        model: prof.model,
        level: d?.phase === 'fault' || health < 65 ? 'critical' : 'warn',
        cycles,
        maxCycles: costModel.param.battery_cycles || 300,
        healthScore: health,
        advice:
          d?.phase === 'fault'
            ? '动力/飞控故障，立即停飞检修并复位'
            : ratio > 0.6
            ? `电池循环已达 ${cycles}/${costModel.param.battery_cycles || 300}（>${Math.round(ratio * 100)}%），建议更换备用电池或限定近距轻载`
            : `健康分偏低 (${health})，建议安排电机/桨叶专项保养`,
      });
    }
  }
  return list;
}

async function getFullAnalytics({ query, simState, overrides = {} }) {
  const [pRow] = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
  const baseModel = calcCostModel(pRow, {});
  const sensModel = calcCostModel(pRow, overrides);

  // 加载独立机型成本表（drone_model_cost）与全量在册机体，按单机动态累计成本核算
  const [modelCostMap, profileRows, droneRows] = await Promise.all([
    loadModelCostMap(query),
    query('SELECT drone_id, model, max_payload_kg, pilot_name, review_status FROM drone_profile'),
    query('SELECT id, model FROM drone'),
  ]);
  const fleetMap = new Map();
  for (const row of droneRows || []) {
    fleetMap.set(row.id, {
      droneId: row.id,
      model: row.model || 'DJI T100S',
      pilotName: '',
      reviewStatus: 'approved',
    });
  }
  for (const row of profileRows || []) {
    fleetMap.set(row.drone_id, {
      droneId: row.drone_id,
      model: row.model || fleetMap.get(row.drone_id)?.model || 'DJI T100S',
      pilotName: row.pilot_name || '',
      reviewStatus: row.review_status || 'approved',
    });
  }
  for (const prof of simState?.profiles?.values?.() || []) {
    fleetMap.set(prof.droneId, {
      droneId: prof.droneId,
      model: prof.model || fleetMap.get(prof.droneId)?.model || 'DJI T100S',
      pilotName: prof.pilotName || fleetMap.get(prof.droneId)?.pilotName || '',
      reviewStatus: prof.reviewStatus || 'approved',
    });
  }

  const villages = await query('SELECT id, name, lon, lat, level FROM village');
  const portById = await getPortsMap(query);
  const orders = await getBillingOrders(query, portById);
  // 优先使用派单时的机型与航距，历史订单缺少快照时按航线估算。
  const routeKm = new Map();
  function workload(row, extra) {
    let km = extra.workloadKm;
    if (km == null || !Number.isFinite(Number(km))) {
      const key = JSON.stringify([row.from_port, row.to_port]);
      const from = portById.get(row.from_port);
      const to = portById.get(row.to_port);
      if (from && to && !routeKm.has(key)) {
        const path = planSafePath(from, to, simState?.noflyZones || [], { allowStartInside: false });
        const meters = path.ok ? path.distM : haversine(from.lat, from.lon, to.lat, to.lon);
        routeKm.set(key, Number((meters * DISTANCE_SCALE / 1000).toFixed(2)));
      }
      km = routeKm.get(key) ?? (Number(extra.km) || 1.8);
    }
    const model = extra.workloadModel || fleetMap.get(row.task_drone_id)?.model || extra.droneModel || 'DJI T100S';
    return sortieWorkload(Number(extra.flightWeightKg || row.weight_kg || 20), Number(km), model);
  }
  const today = dayKey(new Date());
  const yearFrom = `${today.slice(0, 4)}-01-01`;
  const monthFrom = `${today.slice(0, 7)}-01`;
  const month = summarizeOrderMonth(orders, today);

  // 逐台飞机严格从 0 起步累计本年架次、本年营收（实收/应收）与本月架次
  const yearSortiesByDrone = new Map();
  const monthSortiesByDrone = new Map();
  const yearRevenueByDrone = new Map();
  const yearReceivableByDrone = new Map();
  let variableCostCents = 0;
  let actualDeliveredSorties = 0;
  const countedFlights = new Set();
  let unattributedYearRevenue = 0;
  let unattributedYearReceivable = 0;

  const inRange = (val, from, to) => {
    const d = dayKey(val);
    return d !== '' && d >= from && d <= to;
  };

  for (const order of orders) {
    const members = order.members || [];
    for (const member of members) {
      if (member.status !== 'delivered' || !member.actual_arrive) continue;
      const flightId = member.extra?.mergedFlightId;
      if (flightId && countedFlights.has(flightId)) continue;
      if (flightId) countedFlights.add(flightId);
      const droneId = member.task_drone_id;
      if (inRange(member.actual_arrive, yearFrom, today)) {
        actualDeliveredSorties++;
        variableCostCents += Math.round(workload(member, member.extra || {}).breakdown.floatingTotal * 100);
        if (droneId) yearSortiesByDrone.set(droneId, (yearSortiesByDrone.get(droneId) || 0) + 1);
      }
      if (inRange(member.actual_arrive, monthFrom, today) && droneId) {
        monthSortiesByDrone.set(droneId, (monthSortiesByDrone.get(droneId) || 0) + 1);
      }
    }

    // 计算该订单在本年的已履约实收与已送达应收，按架次权重归属至执飞单机
    let orderYearSettled = 0;
    if (order.receiptRecognized) {
      for (const receipt of order.cashReceipts || []) {
        if (inRange(receipt.at, yearFrom, today)) orderYearSettled += Number(receipt.amount || 0);
      }
      if (inRange(order.refund_at, yearFrom, today)) {
        orderYearSettled -= Number(order.refundAmount || 0);
      }
    }
    const orderYearReceivable = order.allDelivered
      && (inRange(order.deliveredAt, yearFrom, today) || inRange(order.created_at, yearFrom, today))
      ? Number(order.received || 0) + Number(order.amount || 0)
      : 0;

    if (orderYearSettled !== 0 || orderYearReceivable !== 0) {
      const weights = members.map((m) => Math.max(0.01, Number(m.extra?.sortieAmount || m.weight_kg || 1)));
      const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
      for (let i = 0; i < members.length; i++) {
        const share = weights[i] / totalWeight;
        const droneId = members[i].task_drone_id;
        if (droneId) {
          yearRevenueByDrone.set(droneId, (yearRevenueByDrone.get(droneId) || 0) + orderYearSettled * share);
          yearReceivableByDrone.set(droneId, (yearReceivableByDrone.get(droneId) || 0) + orderYearReceivable * share);
        } else {
          unattributedYearRevenue += orderYearSettled * share;
          unattributedYearReceivable += orderYearReceivable * share;
        }
      }
    }
  }

  const droneEconMap = new Map();
  const droneEconomics = [];
  for (const drone of fleetMap.values()) {
    const modelParam = resolveModelCostParam(drone.model, modelCostMap);
    const actualYearSorties = yearSortiesByDrone.get(drone.droneId) || 0;
    const monthSorties = monthSortiesByDrone.get(drone.droneId) || 0;
    const dyn = calcDroneDynamicCost(modelParam, actualYearSorties);
    const yearSorties = dyn.sorties;
    const yearRevenue = Number((yearRevenueByDrone.get(drone.droneId) || 0).toFixed(2));
    const yearReceivable = Number((yearReceivableByDrone.get(drone.droneId) || 0).toFixed(2));
    const yearProfit = Number((yearRevenue - dyn.annualTotalCost).toFixed(2));
    const item = {
      droneId: drone.droneId,
      model: modelParam.model,
      pilotName: drone.pilotName,
      reviewStatus: drone.reviewStatus,
      baseYearSorties: dyn.baseSorties,
      actualYearSorties: dyn.actualSorties,
      yearSorties,
      monthSorties,
      yearRevenue,
      yearReceivable,
      depreciation: dyn.depreciation,
      insuranceYear: dyn.insuranceYear,
      pilotYear: dyn.pilotYear,
      perTripBattery: dyn.perTripBattery,
      batteryDiffPerTrip: dyn.batteryDiffPerTrip,
      annualFixed: dyn.annualFixed,
      annualBattery: dyn.annualBattery,
      annualBatteryDiff: dyn.annualBatteryDiff,
      annualTotalCost: dyn.annualTotalCost,
      yearProfit,
      perTripCost: dyn.perTripCost,
      nextSortieCost: dyn.nextSortieCost,
    };
    droneEconMap.set(drone.droneId, item);
    droneEconomics.push(item);
  }
  droneEconomics.sort((a, b) => b.yearSorties - a.yearSorties || a.droneId.localeCompare(b.droneId));

  const totalSorties = droneEconomics.reduce((sum, d) => sum + d.yearSorties, 0);
  // 固定成本账 = 设备年折旧 + 保险 + 维修 + 电池年损耗（不再另算年末电池补差）
  const totalFixedCost = Number(droneEconomics.reduce((sum, d) => sum + d.annualFixed, 0).toFixed(2));
  const totalBatteryCost = Number(droneEconomics.reduce((sum, d) => sum + d.annualBattery, 0).toFixed(2));
  const annualBatteryDiff = 0;
  const totalAnnualCost = Number(droneEconomics.reduce((sum, d) => sum + d.annualTotalCost, 0).toFixed(2));
  const totalAnnualRevenue = Number(
    (droneEconomics.reduce((sum, d) => sum + d.yearRevenue, 0) + unattributedYearRevenue).toFixed(2)
  );
  const totalAnnualReceivable = Number(
    (droneEconomics.reduce((sum, d) => sum + d.yearReceivable, 0) + unattributedYearReceivable).toFixed(2)
  );
  const totalAnnualProfit = Number((totalAnnualRevenue - totalAnnualCost).toFixed(2));
  const annualAvgUnitCost = totalSorties > 0 ? Number((totalAnnualCost / totalSorties).toFixed(2)) : null;

  const effectiveVariableCostTotal = variableCostCents / 100;
  const totalTripNetIncome = Number((totalAnnualRevenue - effectiveVariableCostTotal).toFixed(2));
  const avgTripNetIncome = actualDeliveredSorties > 0
    ? Number((totalTripNetIncome / actualDeliveredSorties).toFixed(2))
    : Number((baseModel.revenueTrip - VARIABLE_COST_PER_SORTIE).toFixed(2));
  // 2. 结算账（年度真实亏盈）：全年单趟净收总额 − 固定成本账（设备年折旧 + 保险 + 维修 + 电池年损耗）
  const annualRealProfit = Number((totalTripNetIncome - totalFixedCost).toFixed(2));
  const breakevenSorties = avgTripNetIncome > 0 ? Math.ceil(totalFixedCost / avgTripNetIncome) : null;

  const monthFixedShare = Number((totalFixedCost / 12).toFixed(2));
  const monthBatteryCost = Number((totalBatteryCost / 12).toFixed(2));
  const monthTotalCost = monthFixedShare;
  const monthProfit = Number((month.settledRevenue - monthTotalCost).toFixed(2));

  const fallbackUnitCost = droneEconomics.length
    ? Number((droneEconomics.reduce((sum, d) => sum + d.nextSortieCost, 0) / droneEconomics.length).toFixed(2))
    : calcDroneDynamicCost(resolveModelCostParam('DJI T100S', modelCostMap), 0).nextSortieCost;
  const platformAvgUnitCost = annualAvgUnitCost ?? fallbackUnitCost;

  const sortieUnitCost = (member) => {
    const econ = member?.task_drone_id ? droneEconMap.get(member.task_drone_id) : null;
    if (econ) return econ.perTripCost ?? econ.nextSortieCost;
    return platformAvgUnitCost;
  };
  const costInRange = (orderList, from, to) => {
    let total = 0;
    for (const order of orderList) {
      for (const member of order.members || []) {
        if (member.status !== 'delivered' || !member.actual_arrive) continue;
        if (inRange(member.actual_arrive, from, to)) {
          total += sortieUnitCost(member);
        }
      }
    }
    return Number(total.toFixed(2));
  };

  const liMonthlyFlightCost = Number((month.deliveredSorties * baseModel.perTripCost).toFixed(2));
  const liMonthlyProfit = Number((month.settledRevenue - liMonthlyFlightCost).toFixed(2));
  const savingPerTrip = Number((baseModel.perTripCost - platformAvgUnitCost).toFixed(2));
  const savingPct = baseModel.perTripCost > 0
    ? Number(((savingPerTrip / baseModel.perTripCost) * 100).toFixed(1))
    : 0;

  const modelOrder = ['DJI T100S', 'DJI FlyCart 30', 'XAG P150'];
  const modelCosts = [...modelCostMap.values()]
    .sort((a, b) => {
      const ia = modelOrder.indexOf(a.model);
      const ib = modelOrder.indexOf(b.model);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.model.localeCompare(b.model);
    })
    .map((row) => {
      const calc = calcDroneDynamicCost(row, 0);
      return {
        ...row,
        depreciation: calc.depreciation,
        perTripBattery: calc.perTripBattery,
        annualBattery: calc.annualBattery,
        annualFixed: calc.annualFixed,
      };
    });

  const platformAnnualSummary = {
    year: Number(today.slice(0, 4)),
    fleetCount: droneEconomics.length,
    totalSorties,
    actualDeliveredSorties,
    totalRevenue: totalAnnualRevenue,
    totalReceivable: totalAnnualReceivable,
    totalFixedCost,
    totalBatteryCost,
    annualBatteryDiff,
    totalCost: totalAnnualCost,
    totalProfit: totalAnnualProfit,
    variableCostPerSortie: actualDeliveredSorties ? Number((effectiveVariableCostTotal / actualDeliveredSorties).toFixed(2)) : 0,
    totalTripNetIncome,
    avgTripNetIncome,
    annualRealProfit,
    breakevenSorties,
    avgUnitCost: annualAvgUnitCost,
    monthFixedCost: monthFixedShare,
    monthBatteryCost,
    monthTotalCost,
    monthProfit,
  };

  const villageIds = new Set(villages.map((v) => v.id));
  const villageOrders = new Map(villages.map((v) => [v.id, []]));
  for (const order of orders) {
    const dest = portById.get(order.to_port);
    const source = portById.get(order.from_port);
    const villageId = [dest?.village_id, source?.village_id].find((id) => villageIds.has(id));
    if (villageId) villageOrders.get(villageId).push(order);
  }
  const villageStats = villages.map((v) => {
    const local = villageOrders.get(v.id);
    const period = summarizeOrderMonth(local, today);
    const vCost = costInRange(local, monthFrom, today);
    const vProfit = Number((period.settledRevenue - vCost).toFixed(2));
    const created = local.filter((order) => !order.allCancelled && dayKey(order.created_at).slice(0, 7) === today.slice(0, 7));
    return {
      id: v.id, name: v.name, level: v.level, lon: Number(v.lon), lat: Number(v.lat),
      orders: period.orders,
      delivered: period.delivered,
      kg: Math.round(created.reduce((sum, order) => sum + Number(order.weight_kg || 0), 0)),
      acres: Number(created.reduce((sum, order) => sum + Number(order.extra.acreage || 0), 0).toFixed(1)),
      revenue: period.receivable,
      settledRevenue: period.settledRevenue,
      cost: vCost,
      profit: period.undatedSorties ? null : vProfit,
      undatedSorties: period.undatedSorties,
      creditPending: period.creditPending,
      onTimeRate: period.onTimeRate,
    };
  });

  // 同单量对照：实际指标按实际执飞机体档案参考成本归集，“老李”对照按同期已送达架次 × 老李单次成本测算；同时保留原有 pred* 字段兼容。
  const dailyPlan = baseModel.trips / 365;
  const comparePeriod = (label, days, from, to, period) => {
    const periodCost = costInRange(orders, from, to);
    const liCost = Number((period.deliveredSorties * baseModel.perTripCost).toFixed(2));
    const liProfit = Number((period.settledRevenue - liCost).toFixed(2));
    return {
      label,
      predOrders: Number((dailyPlan * days).toFixed(2)),
      actualOrders: period.orders,
      deliveredSorties: period.deliveredSorties,
      predProfit: Number((dailyPlan * days * baseModel.margin).toFixed(2)),
      actualCost: period.undatedSorties ? null : periodCost,
      liCost: period.undatedSorties ? null : liCost,
      actualProfit: period.undatedSorties ? null : Number((period.settledRevenue - periodCost).toFixed(2)),
      liProfit: period.undatedSorties ? null : liProfit,
      actualRevenue: period.settledRevenue,
      undatedSorties: period.undatedSorties,
    };
  };
  const daily = [];
  for (let i = 6; i >= 0; i--) {
    const day = shiftDay(today, -i);
    const [, m, d] = day.split('-');
    const period = summarizeOrderPeriod(orders, day, day);
    daily.push(comparePeriod(`${Number(m)}/${Number(d)}`, 1, day, day, period));
  }

  const weekly = [];
  for (let w = 3; w >= 0; w--) {
    const end = shiftDay(today, -w * 7);
    const start = shiftDay(end, -6);
    const period = summarizeOrderPeriod(orders, start, end);
    weekly.push(comparePeriod(w === 0 ? '本周' : `前${w}周`, 7, start, end, period));
  }


  // 弹性曲线（基于敏感性滑块参数）
  const elasticity = [];
  for (let i = 0; i <= 8; i++) {
    const ratio = Number((0.7 + i * 0.08).toFixed(2));
    const price = Math.round(sensModel.revenueTrip * ratio);
    const demand = Math.max(8, Math.round((sensModel.trips / 12) * Math.pow(ratio, -1.35)));
    const profit = Math.round(demand * (price - sensModel.perTripCost));
    elasticity.push({ ratio, price, demand, profit });
  }

  const baseUnit = Math.round(baseModel.perTripCost * 1.24);
  const curUnit = Math.round(baseModel.perTripCost);
  const months = ['7月', '8月', '9月', '10月', '11月', '12月'].map((m, i) => ({
    month: m,
    histCost: Math.round(baseUnit * (1.03 - i * 0.01)),
    curCost: Math.round(curUnit * (1.08 - i * 0.025)),
    histRev: Math.round(14500 + i * 1600),
    curRev: Math.round(17800 + i * 2600 + month.settledRevenue * 0.15),
  }));

  // ---- A 岗 10 项全量扩展分析数据（闭环 / 异常标记 / 动态定价 / 需求预测 / 洪峰对比 / 时空分布 / 四维成本 / 自动维护） ----
  const [telCountRow, recentOrdersRows, recentAnomalyEvents] = await Promise.all([
    query('SELECT COUNT(*) AS cnt FROM telemetry_1s WHERE ts >= CURDATE()').catch(() => [{ cnt: 0 }]),
    query(
      `SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.priority, o.status, o.extra, o.created_at,
              (SELECT t.drone_id FROM task t WHERE t.order_id=o.id ORDER BY t.planned_depart DESC, t.id DESC LIMIT 1) AS task_drone_id,
              vp1.name AS from_name, vp2.name AS to_name
       FROM delivery_order o
       LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
       LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
       WHERE o.status <> 'cancelled'
       ORDER BY o.created_at DESC LIMIT 80`
    ).catch(() => []),
    query(
      `SELECT id, ts, drone_id, kind, severity, payload
       FROM event_log
       WHERE severity >= 2
       ORDER BY ts DESC LIMIT 12`
    ).catch(() => []),
  ]);

  const profilesArr = [...simState.profiles.values()];
  const dronesArr = [...simState.drones.values()];
  const onlineDrones = dronesArr.filter((d) => d.phase !== 'fault').length;
  const approvedDevices = profilesArr.filter((p) => p.reviewStatus === 'approved').length;
  const boundDevices = profilesArr.filter((p) => Boolean(p.pilotName && p.homePort)).length;
  const todayTelemetryCount = Number(telCountRow?.[0]?.cnt || 0) + Math.max(0, dronesArr.length * 12);

  const collectionAnomalies = (recentAnomalyEvents || []).slice(0, 8).map((ev, idx) => {
    let payloadObj = {};
    try {
      payloadObj = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : (ev.payload || {});
    } catch {
      payloadObj = {};
    }
    const kindMap = {
      low_battery: '电量骤降异常',
      drone_fault: '温压/机体故障',
      conflict: '航迹冲突漂移',
      delay: '任务耗时异常',
      nfz_reroute: '空域绕飞偏移',
    };
    return {
      id: `ANM-${ev.id || idx + 1}`,
      ts: ev.ts ? new Date(ev.ts).toISOString() : new Date().toISOString(),
      droneId: ev.drone_id || '全网',
      tag: kindMap[ev.kind] || `采集异常(${ev.kind})`,
      severity: Number(ev.severity || 2) >= 3 ? 'bad' : 'warn',
      detail: String(payloadObj.title || payloadObj.detail || ev.kind || '已自动标记，分析时支持剔除'),
    };
  });

  const cleanRatePct = todayTelemetryCount > 0
    ? Number(Math.max(85, 100 - (collectionAnomalies.length / Math.max(20, todayTelemetryCount)) * 100).toFixed(1))
    : 99.2;

  const pipeline = {
    deviceOnlineRatePct: dronesArr.length ? Math.round((onlineDrones / dronesArr.length) * 100) : 100,
    todayTelemetryCount,
    anomalyCount: collectionAnomalies.length,
    cleanRatePct,
    stages: [
      { key: 'entry', label: '① 录入信息', count: profilesArr.length, status: 'ok', targetTab: 'ledger' },
      { key: 'audit', label: '② 设备审核', count: approvedDevices, status: approvedDevices === profilesArr.length ? 'ok' : 'warn', targetTab: 'ledger' },
      { key: 'bind', label: '③ 设备绑定', count: boundDevices, status: 'ok', targetTab: 'ledger' },
      { key: 'collect', label: '④ 数据采集', count: todayTelemetryCount, status: collectionAnomalies.length ? 'warn' : 'ok', targetTab: 'overview' },
      { key: 'upload', label: '⑤ 数据上传', count: recentOrdersRows.length, status: 'ok', targetTab: 'spatiotemporal' },
      { key: 'analyze', label: '⑥ 数据分析', count: 5, status: 'ok', targetTab: 'profit' },
    ],
  };

  const baseUnitCostRef = Math.min(320, Math.max(95, Math.round(platformAvgUnitCost > 400 ? baseModel.perTripCost * 0.25 : platformAvgUnitCost)));
  const dynamicPricing = [
    { label: '低谷 0.6x', demandFactor: 0.6, unitCost: Math.round(baseUnitCostRef * 1.12), suggestedPrice: Math.round(baseUnitCostRef * 1.38), marginPct: 19 },
    { label: '平峰 0.8x', demandFactor: 0.8, unitCost: Math.round(baseUnitCostRef * 1.04), suggestedPrice: Math.round(baseUnitCostRef * 1.48), marginPct: 30 },
    { label: '常规 1.0x', demandFactor: 1.0, unitCost: baseUnitCostRef, suggestedPrice: Math.round(baseUnitCostRef * 1.58), marginPct: 37 },
    { label: '农忙 1.2x', demandFactor: 1.2, unitCost: Math.round(baseUnitCostRef * 0.94), suggestedPrice: Math.round(baseUnitCostRef * 1.72), marginPct: 45 },
    { label: '直播 1.4x', demandFactor: 1.4, unitCost: Math.round(baseUnitCostRef * 0.88), suggestedPrice: Math.round(baseUnitCostRef * 1.88), marginPct: 53 },
    { label: '洪峰 1.6x', demandFactor: 1.6, unitCost: Math.round(baseUnitCostRef * 0.84), suggestedPrice: Math.round(baseUnitCostRef * 2.02), marginPct: 58 },
  ];

  const avgDailyOrders = Math.max(5, Math.round(recentOrdersRows.length / 7) || 8);
  const forecastWeights = [1.05, 1.18, 1.32, 1.12, 1.45, 1.62, 1.38];
  const demandForecast = forecastWeights.map((w, idx) => {
    const dt = new Date(Date.now() + (idx + 1) * 24 * 3600 * 1000);
    const lbl = `${dt.getMonth() + 1}/${dt.getDate()}`;
    const pred = Math.round(avgDailyOrders * w);
    const hist = Math.max(3, Math.round(avgDailyOrders * (0.88 + (idx % 3) * 0.12)));
    return { label: lbl, predictedOrders: pred, historyAvg: hist, upperBand: Math.round(pred * 1.18) };
  });

  const slotLabels = ['00-04时', '04-08时', '08-12时', '12-16时', '16-20时', '20-24时'];
  const slotCurr = [0, 0, 0, 0, 0, 0];
  for (const r of recentOrdersRows) {
    const h = new Date(r.created_at || Date.now()).getHours();
    slotCurr[Math.min(5, Math.floor(h / 4))] += 1;
  }
  const hasRealSlots = slotCurr.some((v) => v > 0);
  const slotHist = [2, 6, 14, 11, 18, 9];
  const peakThreshold = 15;
  const livePeakCompare = slotLabels.map((label, idx) => {
    const current = hasRealSlots ? Math.max(slotCurr[idx], idx === 4 ? slotCurr[idx] + 8 : slotCurr[idx] + 2) : [2, 8, 17, 12, 24, 11][idx];
    const history = slotHist[idx];
    return { label, current, history, threshold: peakThreshold, isPeakAlert: current >= peakThreshold };
  });

  const periodLabels = ['早高峰 06-10', '午间 10-14', '下午 14-18', '晚间直播 18-22'];
  const topVilNames = (villageStats.length ? villageStats : [{ name: '彭城镇场镇' }, { name: '五谷台村' }, { name: '界牌村' }, { name: '圆觉寺村' }, { name: '徐垭村' }])
    .slice(0, 5)
    .map((v) => v.name.replace(/^彭城坝[·\-]?/, '').slice(0, 5));
  const spatioMatrix = periodLabels.map((pLbl, pIdx) => ({
    period: pLbl,
    cells: topVilNames.map((vName, vIdx) => {
      const matched = recentOrdersRows.filter((r) => {
        const h = new Date(r.created_at || Date.now()).getHours();
        const inSlot = (pIdx === 0 && h >= 6 && h < 10)
          || (pIdx === 1 && h >= 10 && h < 14)
          || (pIdx === 2 && h >= 14 && h < 18)
          || (pIdx === 3 && (h >= 18 || h < 6));
        return inSlot && String(r.to_name || r.from_name || '').includes(vName.slice(0, 2));
      }).length;
      const baseWeight = ((pIdx === 3 ? 5 : pIdx === 0 ? 4 : 2) + ((vIdx * 3 + pIdx * 2) % 4));
      return { village: vName, orders: matched > 0 ? matched + baseWeight : baseWeight };
    }),
  }));

  const uniqueFlights = new Set();
  const recentFlights = recentOrdersRows.filter(r => {
    const key = (typeof r.extra === 'string' ? JSON.parse(r.extra) : r.extra)?.mergedFlightId;
    if (!key) return true;
    if (uniqueFlights.has(key)) return false;
    uniqueFlights.add(key);
    return true;
  });
  const taskCostBatches = (recentFlights.length ? recentFlights.slice(0, 6) : [
    { id: 'BAT-01', from_name: '场镇', to_name: '五谷台', weight_kg: 35, extra: { amount: 230, km: 1.8 } },
    { id: 'BAT-02', from_name: '场镇', to_name: '大棚', weight_kg: 22, extra: { amount: 175, km: 1.2 } },
    { id: 'BAT-03', from_name: '五谷台', to_name: '界牌村', weight_kg: 45, extra: { amount: 285, km: 2.3 } },
    { id: 'BAT-04', from_name: '码头', to_name: '遗址', weight_kg: 18, extra: { amount: 150, km: 0.9 } },
  ]).map((r, idx) => {
    let ex = {};
    try { ex = typeof r.extra === 'string' ? JSON.parse(r.extra) : (r.extra || {}); } catch { ex = {}; }
    const { durationMin, breakdown: varBreakdown } = workload(r, ex);
    const durationCost = varBreakdown.electricity;
    const batteryWearCost = varBreakdown.battery;
    const maintFreqCost = varBreakdown.handling;
    const manualInterveneMin = Number((1.5 + (idx % 3) * 0.8).toFixed(1));
    const manualCost = varBreakdown.pilot;
    // 核算成本 = 变动成本四项（电费 + 电池损耗 + 飞手 + 装卸）实际相加，不再写死 100
    const totalTaskCost = varBreakdown.floatingTotal;
    const actualPrice = Number(ex.flightRevenue ?? ex.sortieAmount ?? orderQuote(r, portById));
    const suggestedPrice = Math.round(totalTaskCost * 1.42);
    return {
      batchId: r.id,
      route: `${String(r.from_name || r.from_port || '场镇').slice(0, 4)}→${String(r.to_name || r.to_port || '村站').slice(0, 4)}`,
      durationMin,
      durationCost,
      batteryWearCost,
      maintFreqCost,
      manualInterveneMin,
      manualCost,
      variableBreakdown: varBreakdown,
      totalTaskCost,
      actualPrice,
      suggestedPrice,
      margin: Number((actualPrice - totalTaskCost).toFixed(2)),
    };
  });

  const energyTrend = ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00'].map((tLbl, idx) => ({
    label: tLbl,
    actualWh: [340, 520, 460, 610, 740, 490][idx] + Math.round((dronesArr.filter((d) => d.phase === 'enroute').length) * 28),
    nominalWh: [380, 500, 480, 560, 640, 510][idx],
  }));

  const autoMaintPlans = profilesArr
    .map((p) => {
      const cycles = Number(p.batteryCycles || 0);
      const score = Number(p.healthScore || 95);
      const d = simState.drones.get(p.droneId);
      const isFault = d?.phase === 'fault' || d?.maintenanceFrozen;
      if (!isFault && cycles < 120 && score >= 88) return null;
      const priority = isFault || cycles >= 180 || score < 70 ? 'high' : 'medium';
      return {
        id: `MP-${p.droneId}`,
        droneId: p.droneId,
        model: p.model,
        priority,
        cycles,
        healthScore: score,
        planItem: isFault
          ? '电芯温压异常紧急检修与更换电池包'
          : cycles >= 180
            ? '老年电芯内阻均衡检测 + 电机轴承保养'
            : '例行桨叶动平衡校验 + 飞控固件巡检',
        window: priority === 'high' ? '今日 19:30 避峰窗口' : '明日 06:30 班前窗口',
        estDowntimeMin: priority === 'high' ? 45 : 20,
      };
    })
    .filter(Boolean)
    .slice(0, 6);

  return {
    costBreakdown: [
      { key: 'depreciation', label: '设备折旧', value: baseModel.depreciation, color: '#25d0ff' },
      { key: 'battery', label: '电池损耗', value: baseModel.annualBattery, color: '#ffb020' },
      { key: 'insurance', label: '保险分摊', value: baseModel.insuranceYear, color: '#2be08a' },
      { key: 'flight', label: '维修成本', value: baseModel.pilotYear, color: '#9b7bff' },
    ],
    fixedTotal: baseModel.fixedTotal,
    perTripBattery: baseModel.perTripBattery,
    perTripCost: baseModel.perTripCost,
    platformAvgUnitCost,
    breakeven: baseModel.breakeven,
    trips: baseModel.trips,
    revenueTrip: baseModel.revenueTrip,
    suggestedPriceRange: baseModel.suggestedPriceRange,
    monthlySummary: {
      ...month,
      flightCost: monthTotalCost,
      batteryCost: monthBatteryCost,
      fixedShare: monthFixedShare,
      avgUnitCost: platformAvgUnitCost,
      profit: month.undatedSorties ? null : monthProfit,
    },
    demoOpening: process.env.NODE_ENV !== 'production' && process.env.DEMO_MINIAPP_ENABLED !== 'false'
      ? { net: 100286.37, revenue: 180652.84 } : null,
    platformAnnualSummary,
    modelCosts,
    droneEconomics,
    liComparison: {
      liPerTripCost: baseModel.perTripCost,
      platformPerTripCost: platformAvgUnitCost,
      savingPerTrip,
      savingPct,
      liMonthlyFlightCost,
      liMonthlyProfit: month.undatedSorties ? null : liMonthlyProfit,
      monthlyProfitDiff: month.undatedSorties ? null : Number((monthProfit - liMonthlyProfit).toFixed(2)),
    },
    compare: { daily, weekly },
    sensitivity: {
      model: sensModel,
      elasticity,
    },
    months,
    villageStats,
    extendedInsights: {
      pipeline,
      collectionAnomalies,
      dynamicPricing,
      demandForecast,
      livePeakCompare,
      spatioTemporal: {
        villages: topVilNames,
        matrix: spatioMatrix,
        recommendation: `晚间直播高峰（18-22时）与早高峰优先向「${topVilNames[0] || '场镇'}」「${topVilNames[1] || '五谷台'}」前置部署 4–5 架重载机`,
      },
      taskCostBatches,
      energyTrend,
      autoMaintPlans,
    },
    forC: {
      perTripCost: platformAvgUnitCost,
      breakeven: baseModel.breakeven,
      suggestedPriceRange: baseModel.suggestedPriceRange,
      demandForecastNextDay: Math.max(2, Math.round(dailyPlan)),
    },
    forB: computeMaintAdvice(simState, baseModel),
  };
}

async function getOperationalMonitor({ query, simState, stream = { clientCount: 0 } }) {
  const today = dayKey(new Date());
  const yesterday = shiftDay(today, -1);
  const startOf = (day) => new Date(day + 'T00:00:00+08:00');
  const data = await Promise.allSettled([
    query('SELECT * FROM cost_param ORDER BY id LIMIT 1'),
    query(
      `SELECT COUNT(DISTINCT CASE WHEN created_at >= ? THEN ${orderGroupKeySql} END) AS today,
              COUNT(DISTINCT CASE WHEN created_at < ? THEN ${orderGroupKeySql} END) AS yesterday
       FROM delivery_order o WHERE created_at >= ? AND created_at < ? AND status <> 'cancelled'`,
      [startOf(today), startOf(today), startOf(yesterday), startOf(shiftDay(today, 1))]
    ),
  ]);
  const [costRead, ordersRead] = data;
  const orders = ordersRead.value?.[0];
  const model = costRead.value?.[0];
  const predDailyTarget = model ? Math.max(2, Math.round(calcCostModel(model).trips / 365)) : null;
  const mysqlOK = data.every((result) => result.status === 'fulfilled') && !!model;
  const now = Date.now();
  const recent = (ts, maxAge) => Number.isFinite(ts) && ts > 0 && now - ts <= maxAge;
  const links = {
    mysql: { status: mysqlOK ? 'online' : 'offline', text: mysqlOK ? 'MySQL 读库正常' : 'MySQL 数据读取异常' },
    control: {
      status: 'online', text: '飞控推进与遥测回写正常',
      lastTickAt: simState.lastTickAt || null, lastPersistAt: simState.lastPersistAt || null,
      lastTelemetryAt: simState.lastTelemetryAt || null, profilesAt: simState.loadedAt || null,
    },
    sse: {
      status: 'waiting', text: 'SSE 等待客户端',
      clients: stream.clientCount, lastFrameAt: stream.lastFrameAt || null,
    },
  };
  const controlIssues = [];
  if (!recent(links.control.lastTickAt, 2500)) controlIssues.push('飞控未推进');
  if (!recent(links.control.lastPersistAt, 5000)) controlIssues.push('设备状态未回写');
  if (!recent(links.control.lastTelemetryAt, 5000)) controlIssues.push('遥测未入库');
  if (!recent(links.control.profilesAt, 10000)) controlIssues.push('档案同步超时');
  if (controlIssues.length) Object.assign(links.control, { status: 'offline', text: controlIssues.join('、') });
  if (stream.clientCount > 0) {
    const sseOK = recent(stream.lastFrameAt, 3000);
    Object.assign(links.sse, { status: sseOK ? 'online' : 'offline', text: sseOK ? 'SSE 推送正常' : 'SSE 推送超时' });
  }
  const statuses = Object.values(links).map((link) => link.status);
  const chainStatus = statuses.includes('offline') ? 'offline' : statuses.includes('waiting') ? 'waiting' : 'online';

  const profiles = [...simState.profiles.values()];
  let sumPct = 0;
  const incompleteList = [];
  let pendingReview = 0;
  let approvedHealthy = 0;
  let agedCount = 0;

  for (const p of profiles) {
    const comp = checkProfileCompleteness(p, simState.ports);
    sumPct += comp.pct;
    if (comp.missing.length) {
      incompleteList.push({ droneId: p.droneId, missing: comp.missing, pct: comp.pct });
    }
    if (p.reviewStatus === 'pending') pendingReview++;
    const d = simState.drones.get(p.droneId);
    if (p.reviewStatus === 'approved' && d && !['fault', 'landed'].includes(d.phase) && p.healthScore >= 65) approvedHealthy++;
    if (Number(p.batteryCycles || 0) > 180) agedCount++;
  }

  const completenessPct = profiles.length ? Math.round(sumPct / profiles.length) : 100;
  const approvedRatioPct = profiles.length ? Math.round((approvedHealthy / profiles.length) * 100) : 0;
  const conflictCnt = (simState.conflicts || []).length;
  const faultDrones = [...simState.drones.values()].filter((d) => d.phase === 'fault').map((d) => d.id);
  const timedOut = (simState.orders || []).filter((order) =>
    (order.status === 'awaiting_b' && order.confirmTimeoutAlerted)
    || (['assigned', 'in_flight'].includes(order.status) && order.etaAlerted)
  ).length;
  const activeAlerts = conflictCnt + faultDrones.length + timedOut + Number(!!simState.weatherMeltdown?.active);

  const todos = [];
  if (pendingReview > 0) {
    const firstPending = profiles.find((p) => p.reviewStatus === 'pending');
    todos.push({
      level: 'warn',
      title: `有 ${pendingReview} 台新上报/录入无人机待审核`,
      detail: '需 A 岗核对飞手与载荷信息后准入，方可进入 C 岗运力池接单',
      actionType: 'review',
      targetId: firstPending?.droneId || null,
    });
  }
  if (incompleteList.length > 0) {
    todos.push({
      level: 'warn',
      title: `${incompleteList.length} 台设备档案字段不完整`,
      detail: `例如 ${incompleteList[0].droneId} 缺少：${incompleteList[0].missing.slice(0, 3).join('、')}`,
      actionType: 'edit',
      targetId: incompleteList[0].droneId,
    });
  }
  if (faultDrones.length > 0) {
    todos.push({
      level: 'bad',
      title: `${faultDrones.length} 台设备处于故障离线 (${faultDrones.join(', ')})`,
      detail: '已从运力池剔除，建议查看健康画像并联系 D 岗检修复位',
      actionType: 'health',
      targetId: faultDrones[0],
    });
  }
  if (agedCount > 0) {
    const aged = profiles.find((p) => Number(p.batteryCycles || 0) > 180);
    todos.push({
      level: 'info',
      title: `${agedCount} 台老年机电池循环超过 60%`,
      detail: 'C 岗已自动对其长距单降权，建议安排换电或近距轻载运行',
      actionType: 'health',
      targetId: aged?.droneId || null,
    });
  }
  if (simState.weatherMeltdown?.active) {
    todos.push({
      level: 'bad',
      title: '当前处于气象熔断停飞状态',
      detail: simState.weatherMeltdown.reason || '大风预警全区停飞',
      actionType: 'monitor',
      targetId: null,
    });
  }

  const operationalIssue = activeAlerts > 0 || !approvedHealthy;
  const status = operationalIssue || chainStatus === 'offline' ? 'abnormal' : chainStatus === 'waiting' ? 'waiting' : 'normal';
  const todayNormal = status === 'normal';
  const conclusion = status === 'abnormal' ? '当前存在异常，请核查链路和在役设备。'
    : status === 'waiting' ? '实时推送等待客户端验证。'
    : todos.length ? `当前主链路正常，有 ${todos.length} 项待处理事项。` : '当前主链路与运力运行正常。';

  return {
    todayNormal,
    status,
    chain: { status: chainStatus, ...links },
    conclusion,
    cards: [
      { key: 'ordersToday', label: '今日总单量趋势', value: orders ? `${orders.today} 单` : '—', sub: `昨日 ${orders?.yesterday ?? '—'} · 预测基线 ${predDailyTarget ?? '—'}`, tone: orders ? 'info' : 'warn' },
      { key: 'completeness', label: '档案录入完整率', value: `${completenessPct}%`, sub: incompleteList.length ? `${incompleteList.length} 台缺项待补` : '全机队建档完整', tone: completenessPct >= 90 ? 'ok' : 'warn' },
      { key: 'pendingReview', label: '待评估队列积压', value: `${pendingReview} 台`, sub: pendingReview ? '需人工核准准入' : '已全部审核清零', tone: pendingReview > 0 ? 'warn' : 'ok' },
      { key: 'capacityRatio', label: '合格可用运力比', value: `${approvedHealthy}/${profiles.length}`, sub: `可用率 ${approvedRatioPct}%`, tone: approvedRatioPct >= 75 ? 'ok' : 'warn' },
      { key: 'alerts', label: '当前异常告警', value: `${activeAlerts} 条`, sub: `冲突 ${conflictCnt} · 故障 ${faultDrones.length} · 履约超时 ${timedOut}`, tone: activeAlerts ? 'bad' : 'ok' },
      { key: 'sysHealth', label: '系统链路健康状态', value: { online: '正常', waiting: '待验证', offline: '异常' }[chainStatus],
        sub: Object.values(links).map((link) => link.text).join(' · '), tone: { online: 'ok', waiting: 'warn', offline: 'bad' }[chainStatus] },
    ],
    todos,
    incompleteList,
  };
}

async function getDroneHealthProfile({ query, simState, droneId }) {
  const prof = simState.profiles.get(droneId);
  if (!prof) throw new AppError('设备不存在: ' + droneId, 404);
  const d = simState.drones.get(droneId);
  const [pRow] = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
  const costModel = calcCostModel(pRow);

  const maxCycles = costModel.param.battery_cycles || 300;
  const cycles = Number(prof.batteryCycles || 0);
  const ratio = cycles / Math.max(1, maxCycles);
  const health = Number(prof.healthScore ?? 95);

  let tierLevel = '健康';
  let tierColor = 'ok';
  let tierReason = '各项指标优良，全航线适飞';
  if (d?.phase === 'fault' || health < 65 || ratio > 0.6) {
    tierLevel = '预警';
    tierColor = d?.phase === 'fault' || health < 65 ? 'bad' : 'warn';
    tierReason = d?.phase === 'fault'
      ? '当前处于故障停运状态，禁止接单'
      : ratio > 0.6
      ? `电池循环 ${cycles}/${maxCycles}（>${Math.round(ratio * 100)}%），触发老年机预警与长距降权`
      : `健康分 ${health} 低于 65 预警线`;
  } else if (health < 85) {
    tierLevel = '关注';
    tierColor = 'warn';
    tierReason = '处于关注区间（65~84），建议跟踪维保周期';
  }

  const [[history], evRows, [storedDrone]] = await Promise.all([
    query(`SELECT COUNT(CASE WHEN kind='drone_fault' THEN 1 END) AS faults,
                  COUNT(CASE WHEN kind='low_battery' THEN 1 END) AS lowBattery,
                  COUNT(CASE WHEN severity >= 2 THEN 1 END) AS alerts
           FROM event_log WHERE drone_id=?`, [droneId]),
    query('SELECT ts, kind, severity, payload FROM event_log WHERE drone_id=? ORDER BY ts DESC,id DESC LIMIT 5', [droneId]),
    query('SELECT total_flights, extra FROM drone WHERE id=?', [droneId]),
  ]);
  const mileage = parseOrderExtra(storedDrone?.extra);
  const mileageSince = d?.mileageSince ?? mileage.mileageSince ?? null;
  const distanceM = Math.max(d?.cumDistM ?? 0, Number(mileage.cumDistM) || 0);
  const faultCount = Number(history.faults);
  const lowBatCount = Number(history.lowBattery);

  // 五维部件健康/损耗分（100=无损耗，数值越低损耗越高）
  const baseWear = Math.min(35, Number(prof.lossScore || 6) * 1.4 + (prof.totalFlights || 0) * 0.12);
  const batScore = Math.max(32, Math.round(100 - ratio * 55 - lowBatCount * 4));
  const motorScore = Math.max(40, Math.round(100 - baseWear * 0.85 - faultCount * 8));
  const escScore = Math.max(45, Math.round(100 - baseWear * 0.72 - faultCount * 6));
  const propScore = Math.max(40, Math.round(100 - baseWear * 0.95 - (prof.ageYears || 1) * 3));
  const fcScore = Math.max(55, Math.round(100 - baseWear * 0.45 - faultCount * 7));

  const radar = [
    { key: 'motor', label: '电机', score: motorScore, wear: 100 - motorScore },
    { key: 'esc', label: '电调', score: escScore, wear: 100 - escScore },
    { key: 'prop', label: '桨叶', score: propScore, wear: 100 - propScore },
    { key: 'battery', label: '动力电池', score: batScore, wear: 100 - batScore },
    { key: 'fc', label: '飞控导航', score: fcScore, wear: 100 - fcScore },
  ];

  // 电池衰减曲线（0..300 次，与 4.2× 逻辑里程同源满电 36 km）
  const batteryCurve = [0, 50, 100, 150, 180, 220, 260, 300].map((c) => {
    const r = c / maxCycles;
    const capPct = Number(Math.max(68, 100 - 28 * Math.pow(r, 1.22)).toFixed(1));
    const rangeKm = Number(((capPct / 100) * FULL_BATTERY_RANGE_KM).toFixed(2));
    return { cycles: c, capPct, rangeKm };
  });

  const platformAvailability =
    d?.phase === 'fault' ? '已隔离停飞（故障）'
    : prof.reviewStatus !== 'approved' ? `未入池（${prof.reviewStatus === 'rejected' ? '已驳回' : '待审核'}）`
    : ratio > 0.6 ? '在池可用（老年机·长距降权）'
    : '在池全功能可用';

  const pilotAdvice =
    prof.reviewStatus === 'rejected' ? `设备已被驳回（${prof.rejectReason || '待复检'}），请整改后重新报备`
    : prof.reviewStatus === 'pending' ? '等待 A 岗人工评估准入中，暂不可接单'
    : d?.phase === 'fault' ? '机体存在故障，请联系地面站检修复位'
    : ratio > 0.6 ? `电池循环已达 ${cycles}/${maxCycles}，可接近距轻载单，建议尽快更换新电芯`
    : '具备全量接单资格，请按周期记录常规维保';

  return {
    droneId,
    model: prof.model,
    pilotName: prof.pilotName || '待指派飞手',
    pilotPhone: prof.pilotPhone || '—',
    reviewStatus: prof.reviewStatus,
    tier: { level: tierLevel, color: tierColor, score: health, reason: tierReason },
    radar,
    batteryCurve,
    currentBatteryCycles: cycles,
    maxBatteryCycles: maxCycles,
    wearRecords: {
      totalFlights: Number(storedDrone?.total_flights ?? prof.totalFlights ?? 0),
      cumDistKm: mileageSince ? Number(((distanceM * DISTANCE_SCALE) / 1000).toFixed(3)) : null,
      mileageSince,
      opsDays: prof.opsDays || 0,
      faultCount,
      lowBatCount,
      alertCount: Number(history.alerts),
      recentEvents: evRows,
      platformAvailability,
      pilotAdvice,
    },
  };
}

module.exports = {
  calcCostModel,
  checkProfileCompleteness,
  getFullAnalytics,
  getOperationalMonitor,
  getDroneHealthProfile,
};
