/**
 * A / C / D 唯一同源成本与经营分析引擎
 * 禁止在不同界面各自算一套：A 岗分析、C 岗成本闸与后续 D 岗对账共用此模块。
 */

const { orderGroupKeySql, parseOrderExtra } = require('./order_fulfillment');
const { dayKey, shiftDay, getPortsMap, getBillingOrders, summarizeOrderPeriod, summarizeOrderMonth } = require('./order_reporting');
const { airspacePorts, serviceTypes } = require('./dispatch_policy');
const { profileFieldError, defaultUnitCostForModel } = require('../src/droneProfileFields.mjs');
const { readWeeklyRoster } = require('../src/weeklyRoster.mjs');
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

  // 加载各机体档案参考成本，驱动平台当月真实飞行成本与村域毛利核算（与 C 岗第⑤约束同源）
  const profileRows = await query('SELECT drone_id, model, max_payload_kg, unit_cost FROM drone_profile');
  const droneCostMap = new Map();
  for (const row of profileRows || []) {
    const cost = Number(row.unit_cost);
    droneCostMap.set(
      row.drone_id,
      Number.isFinite(cost) && cost >= 0 ? cost : defaultUnitCostForModel(row.model, row.max_payload_kg)
    );
  }
  for (const prof of simState?.profiles?.values?.() || []) {
    const cost = Number(prof.unitCost);
    droneCostMap.set(
      prof.droneId,
      Number.isFinite(cost) && cost >= 0 ? cost : defaultUnitCostForModel(prof.model, prof.maxPayloadKg)
    );
  }
  const fleetCosts = [...droneCostMap.values()];
  const fleetAvgUnitCost = fleetCosts.length
    ? Number((fleetCosts.reduce((sum, v) => sum + v, 0) / fleetCosts.length).toFixed(2))
    : defaultUnitCostForModel('DJI T100S', 50);

  const villages = await query('SELECT id, name, lon, lat, level FROM village');
  const portById = await getPortsMap(query);
  const orders = await getBillingOrders(query, portById);
  const today = dayKey(new Date());
  const monthFrom = `${today.slice(0, 7)}-01`;
  const month = summarizeOrderMonth(orders, today);
  const monthFixedShare = Math.round((baseModel.depreciation + baseModel.insuranceYear + baseModel.pilotYear) / 12);
  const sortieUnitCost = (member) => {
    if (member?.task_drone_id && droneCostMap.has(member.task_drone_id)) {
      return droneCostMap.get(member.task_drone_id);
    }
    return fleetAvgUnitCost;
  };
  const costInRange = (orderList, from, to) => {
    let total = 0;
    for (const order of orderList) {
      for (const member of order.members || []) {
        if (member.status !== 'delivered' || !member.actual_arrive) continue;
        const d = dayKey(member.actual_arrive);
        if (d !== '' && d >= from && d <= to) {
          total += sortieUnitCost(member);
        }
      }
    }
    return Number(total.toFixed(2));
  };
  const monthFlightCost = costInRange(orders, monthFrom, today);
  const platformAvgUnitCost = month.deliveredSorties > 0
    ? Number((monthFlightCost / month.deliveredSorties).toFixed(2))
    : fleetAvgUnitCost;
  const monthProfit = Number((month.settledRevenue - monthFlightCost).toFixed(2));
  const liMonthlyFlightCost = Number((month.deliveredSorties * baseModel.perTripCost).toFixed(2));
  const liMonthlyProfit = Number((month.settledRevenue - liMonthlyFlightCost).toFixed(2));
  const savingPerTrip = Number((baseModel.perTripCost - platformAvgUnitCost).toFixed(2));
  const savingPct = baseModel.perTripCost > 0
    ? Number(((savingPerTrip / baseModel.perTripCost) * 100).toFixed(1))
    : 0;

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

  return {
    costBreakdown: [
      { key: 'depreciation', label: '设备折旧', value: baseModel.depreciation, color: '#25d0ff' },
      { key: 'battery', label: '电池损耗', value: baseModel.annualBattery, color: '#ffb020' },
      { key: 'insurance', label: '保险分摊', value: baseModel.insuranceYear, color: '#2be08a' },
      { key: 'flight', label: '飞手运维', value: baseModel.pilotYear, color: '#9b7bff' },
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
      flightCost: monthFlightCost,
      fixedShare: monthFixedShare,
      avgUnitCost: platformAvgUnitCost,
      profit: month.undatedSorties ? null : monthProfit,
    },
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
      detail: '已从运力池剔除，建议查看健康画像并联系 B 岗检修复位',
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

  // 电池衰减曲线（0..300 次）
  const batteryCurve = [0, 50, 100, 150, 180, 220, 260, 300].map((c) => {
    const r = c / maxCycles;
    const capPct = Number(Math.max(68, 100 - 28 * Math.pow(r, 1.22)).toFixed(1));
    const rangeKm = Number(((capPct / 100) * 9.0).toFixed(2));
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
      cumDistKm: mileageSince ? Number((distanceM / 1000).toFixed(3)) : null,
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
