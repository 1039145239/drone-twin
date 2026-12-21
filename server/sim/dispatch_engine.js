const orderNumbers = require('../order_numbers');
const { recordDispatch } = require('../cost_review');
const { randomUUID } = require('node:crypto');
const { query, transaction, orderTransaction } = require('../db');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');
const { invalidateReports } = require('../lib/report_cache');
const { calcCostModel } = require('../analytics');
const {
  loadModelCostMap,
  loadYearSortiesByDrone,
  resolveModelCostParam,
  sortieWorkload,
  calcDroneDynamicCost,
} = require('../model_costs');
const { getOrderGroup, parseOrderExtra, summarizeFulfillment, deliveryDueAt } = require('../order_fulfillment');
const { checkBooking, checkRoster, checkProfilePermission } = require('../dispatch_policy');
const { orderQuote, allocateSortieRevenue } = require('../order_pricing');
const { MARGIN_FAILED, GROUP_MARGIN_FAILED } = require('../../shared/dispatch_stages.mjs');
const { evaluateCargoPurpose } = require('../../shared/compliance.mjs');
const { defaultUnitCostForModel } = require('../../src/droneProfileFields.mjs');
const {
  state,
  requireOrderPool,
  weatherHeldIds,
  nextOrderId,
  addPoolOrders,
  DISTANCE_SCALE,
  CRUISE_MPS,
  plannedBatteryUse,
  DISPATCH_MS,
  MAX_FLYING,
  B_CONFIRM_MS,
  B_MIN_HEALTH,
  NEW_ORDER_MS,
  rnd,
  pick,
  pushAlert,
  logEvent,
  dispatchConflict,
} = require('./state');
const { haversine, planSafePath } = require('./pathfinding');

const log = logger.child({ module: 'dispatch' });

async function readDispatchCostModel(read = query, lock = false) {
  const [param] = await read(`SELECT * FROM cost_param ORDER BY id LIMIT 1${lock ? ' FOR SHARE' : ''}`);
  return param ? calcCostModel(param) : null;
}

function flagConfirmationTimeout() {
  // D 岗已取消超时告警 (>15s)，接单弹窗保持常驻直至完成七项出库核验
}

function flagDeliveryTimeout(order, now) {
  if (order.etaTargetAt == null || now <= order.etaTargetAt || order.etaAlerted) return;
  order.etaAlerted = true;
  pushAlert(
    'warn', 'DELIVERY_TIMEOUT', `订单 ${order.id} 送达超时`,
    `执飞 ${order.assignedDrone} 超出送达时限`, order.assignedDrone, order.id
  );
}

// ---------------- 五约束派单打分（含老年机降权 & D岗硬互斥锁） ----------------
function requiresPayment(order) {
  return order.extra?.source === 'miniapp' && order.extra?.paymentRequired && order.paymentStatus !== 'succeeded';
}

function operatingBlockers(order, drone, profile, durationMs, now) {
  return [
    requiresPayment(order) ? '订单尚未支付' : null,
    checkBooking(order, now, durationMs),
    checkRoster(profile?.weeklySlots, now, durationMs),
    ...checkProfilePermission(profile, state.ports, [drone.home.id, order.from_port, order.to_port], order.extra?.serviceType || 'lift'),
  ].filter(Boolean);
}

function scoreCandidates(order, {
  modelCosts = state.modelCosts,
  droneYearSorties = state.droneYearSorties,
  mergedKm = null,
  reservedDroneId = null,
  eligible = null,
  mode = order.dispatchMode,
} = {}) {
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  if (!from || !to) return [];

  const deliveryPlan = planSafePath(from, to, { allowStartInside: false });
  const rawLegDist = deliveryPlan.ok ? deliveryPlan.distM : haversine(from.lat, from.lon, to.lat, to.lon);
  const legDist = rawLegDist * DISTANCE_SCALE;
  const legKm = mergedKm ?? Number((legDist / 1000).toFixed(2));
  const weightKg = Number(order.weight_kg || 20);
  const split = Boolean(order.extra?.splitGroupId);
  const estRevenue = split ? order.extra.sortieAmount ?? null : orderQuote(order, state.ports);
  const minGroupRevenue = split ? order.extra.groupMinSortieAmount ?? null : estRevenue;
  const hasQuote = Number.isFinite(estRevenue) && Number.isFinite(minGroupRevenue);
  const purposeCheck = evaluateCargoPurpose(order);
  const serviceType = String(order.extra?.serviceType || 'lift').toLowerCase();
  const isDownlinkParcel = serviceType === 'downlink' || Boolean(order.extra?.isDownlinkParcel);
  const now = Date.now();
  const cands = [];

  for (const d of state.drones.values()) {
    if (eligible && !eligible.has(d.id)) continue;
    const prof = state.profiles.get(d.id) || {
      model: d.model || 'DJI T100S',
      maxPayloadKg: 50,
      reviewStatus: '',
      radiusKm: 12.0,
      batteryCycles: 80,
      unitCost: defaultUnitCostForModel(d.model, 50),
    };
    const modelParam = resolveModelCostParam(prof.model || d.model, modelCosts);
    const yearSorties = Math.max(0, Number(droneYearSorties?.get?.(d.id) || 0));
    const dynCost = calcDroneDynamicCost(modelParam, yearSorties);
    // C岗第⑤关核算成本与 A 岗四维表同源：按机型、载重、航距、时长计算四项（电费+飞手+装卸+电池，各项20~40浮动）实际之和
    const { breakdown: varCost } = sortieWorkload(weightKg, legKm, prof.model || d.model);
    const unitCost = varCost.floatingTotal;
    const hasCost = Number.isFinite(unitCost) && unitCost >= 0;
    const estMargin = hasQuote && hasCost ? Number((estRevenue - unitCost).toFixed(2)) : null;
    const g5Ok = estMargin != null && estMargin >= 0 && minGroupRevenue >= unitCost;
    const approachPlan = (Math.abs(d.lat - from.lat) < 1e-6 && Math.abs(d.lon - from.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false, path: [{ lat: d.lat, lon: d.lon }] }
      : planSafePath({ lat: d.lat, lon: d.lon }, from, { allowStartInside: false });
    const returnPlan = (Math.abs(to.lat - d.home.lat) < 1e-6 && Math.abs(to.lon - d.home.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false, path: [{ lat: to.lat, lon: to.lon }] }
      : planSafePath(to, d.home, { allowStartInside: false });
    const rawDistFrom = approachPlan.ok ? approachPlan.distM : haversine(d.lat, d.lon, from.lat, from.lon);
    const rawHomeToFrom = haversine(d.home.lat, d.home.lon, from.lat, from.lon);
    const rawDistTo = haversine(d.home.lat, d.home.lon, to.lat, to.lon);
    const rawReturnDist = returnPlan.ok ? returnPlan.distM : rawDistTo;
    const rawMaxEndpointDist = Math.max(rawHomeToFrom, rawDistTo);
    const rawTotalDistance = rawDistFrom + rawLegDist + rawReturnDist;

    const distFrom = rawDistFrom * DISTANCE_SCALE;
    const maxEndpointDist = Math.max(rawMaxEndpointDist * DISTANCE_SCALE, Number(order.extra?.operationRadiusKm || 0) * 1000);
    const totalDistance = rawTotalDistance * DISTANCE_SCALE;
    const maxRadiusM = (prof.radiusKm || 12.0) * 1000;
    const need = plannedBatteryUse(rawTotalDistance);
    const durationMs = Math.ceil((rawTotalDistance / CRUISE_MPS + 60) * 1000) + (mode === 'confirm_b' ? B_CONFIRM_MS : 0);

    const cycles = Number(prof.batteryCycles || 0);
    const isAged = cycles > 180; // 超过 300 次寿命 60% 标记为老年机
    const isLongOrHeavy = legDist > 4500 || weightKg > prof.maxPayloadKg * 0.65;
    const agedPenalty = isAged ? (isLongOrHeavy ? 0.30 : 0.04) : 0;

    // 1. 作业半径（逻辑距离 8–10km 口径）
    const g1Ok = maxEndpointDist <= maxRadiusM;
    // 2. 机型载荷
    const g2Ok = weightKg <= prof.maxPayloadKg;
    // 3. 电池电量
    const minNeed = Math.max(25, need + 8);
    const g3Ok = d.battery >= minNeed;
    // 0. 前置「合规闸门」（一票否决：用途 → 空域 → 实名，不可被经营特批绕过）
    const blockers = operatingBlockers(order, d, prof, durationMs, now);
    if (state.weatherMeltdown.active) blockers.push('气象熔断停飞');
    if (prof.reviewStatus !== 'approved' || state.reviewingDrones.has(d.id)) blockers.push('A岗未准入或正在审核');
    else if (mode === 'confirm_b' && Number(prof.healthScore ?? 0) < B_MIN_HEALTH) blockers.push('机体健康未达到 D 岗安检要求');
    const blockedZone = deliveryPlan.blocked ? deliveryPlan.zone
      : approachPlan.blocked ? approachPlan.zone
      : returnPlan.blocked ? returnPlan.zone
      : null;
    if (blockedZone) blockers.push(`起降点位于禁飞区(${blockedZone.name})`);
    else if (!deliveryPlan.ok || !approachPlan.ok || !returnPlan.ok) blockers.push('禁飞区完全阻断，无可行绕飞航线');
    if (d.manual || d.phase === 'manual') blockers.push('D岗驾驶中·锁定');
    else if (d.maintenanceFrozen) blockers.push('检修冻结·待维护恢复');
    else if (order.extra?.replacementFor === d.id) blockers.push('原故障机不可补派');
    else if (d.faultFrozen) blockers.push('故障处置冻结');
    else if (d.phase === 'fault' || d._faulting) blockers.push('机体故障停运');
    else if (d.phase === 'landed') blockers.push('已迫降待回巢');
    else if (d.phase !== 'idle' || (d._assigning && d.id !== reservedDroneId)) blockers.push('档期占用/忙');

    const profileAirspaceBlocker = blockers.find((b) => b.includes('空域权限'));
    const airspaceOk = !blockedZone && deliveryPlan.ok && approachPlan.ok && returnPlan.ok && !profileAirspaceBlocker;
    const airspaceDetail = airspaceOk
      ? (deliveryPlan.detoured || approachPlan.detoured || returnPlan.detoured
        ? '适飞空域内（已避开管制/禁飞区绕飞）'
        : '目的地与航线均在彭城坝适飞空域内')
      : blockedZone
        ? `命中管制/禁飞空域(${blockedZone.name})·暂缓派单`
        : profileAirspaceBlocker || '管制/禁飞区阻断航线·暂缓派单';

    const uomOk = prof.uomRegistered !== false;
    const certOk = prof.pilotCertified !== false;
    const realnameOk = uomOk && certOk;
    const realnameDetail = realnameOk
      ? `UOM实名(${prof.uomRegNo || `UOM-${d.id}`}) · 操控员持证(${prof.pilotCertNo || `CAAC-${d.id}`})`
      : !uomOk && !certOk
        ? '未完成 UOM 实名登记且操控员未持证·不予派单'
        : !uomOk
          ? '执飞机未完成 UOM 实名登记·不予派单'
          : '操控员未持证·不予派单';

    const complianceOk = purposeCheck.ok && airspaceOk && realnameOk;
    const complianceDetail = complianceOk
      ? '用途✓ · 适飞空域✓ · UOM实名与操控员持证✓'
      : !purposeCheck.ok
        ? purposeCheck.reason
        : !airspaceOk
          ? airspaceDetail
          : realnameDetail;

    const g4Ok = blockers.length === 0;
    const detoured = deliveryPlan.detoured || approachPlan.detoured || returnPlan.detoured;
    const scheduleReason = g4Ok
      ? (detoured ? '预约、排班、空域符合（Dijkstra 已自动规划绕飞禁飞区）' : '预约、排班、空域和服务类型均符合')
      : blockers.join('；');

    let reject = null;
    if (!purposeCheck.ok) reject = purposeCheck.reason;
    else if (!g4Ok) reject = blockers[0];
    else if (!realnameOk) reject = realnameDetail;
    else if (!g1Ok) reject = `超半径>${prof.radiusKm}km`;
    else if (!g2Ok) reject = `超载荷>${prof.maxPayloadKg}kg`;
    else if (!g3Ok) reject = '剩余电量不足';
    else if (!hasCost) reject = 'A岗档案参考成本未就绪';
    else if (!hasQuote) reject = '缺少整单报价或架次分摊';
    else if (!g5Ok) reject = estMargin < 0 ? MARGIN_FAILED : GROUP_MARGIN_FAILED;

    // 边际增量成本（不含全年折旧/保险/飞手固定摊销，仅计单次电池损耗 + 航程能耗与边际维保）
    const dijkstraDistM = Math.round(distFrom + legDist);
    const prefStr = String(prof.preferredRoutes || '');
    const supportsAgri = /spray|spread|patrol/i.test(String(prof.serviceTypes || ''));
    const nearPickup = rawDistFrom <= 80;
    const matchesCorridor = prefStr.includes(order.from_port) || prefStr.includes(order.to_port) || nearPickup;
    const isPiggyback = Boolean(supportsAgri && (matchesCorridor || isDownlinkParcel));
    const isDownlinkPiggyback = Boolean(isDownlinkParcel && isPiggyback);
    // 顺路叠加（植保打药/撒肥/巡田返程顺路捎带普通包裹）：仅计回程增量绕行代价；否则计全段 Dijkstra 航线代价
    const incrementalDistM = isDownlinkPiggyback
      ? Math.max(120, Math.round(distFrom * 0.14 + legDist * 0.18))
      : isPiggyback
        ? Math.max(180, Math.round(distFrom * 0.18 + (nearPickup ? legDist * 0.22 : legDist * 0.42)))
        : dijkstraDistM;
    const marginalCost = Number((
      (isDownlinkPiggyback ? dynCost.perTripBattery * 0.28 : dynCost.perTripBattery)
      + (incrementalDistM / 1000) * 0.92
      + (weightKg * 0.08)
    ).toFixed(2));
    const businessOverrideEligible = order.confirmStatus === 'confirmed' && complianceOk && g1Ok && g2Ok && g3Ok && g4Ok &&
      hasCost && hasQuote && !g5Ok;
    const hardPass = complianceOk && g1Ok && g2Ok && g3Ok && g4Ok;

    cands.push({
      drone: d.id,
      model: prof.model,
      max_kg: prof.maxPayloadKg,
      radius_km: prof.radiusKm,
      workloadKm: legKm,
      unit_cost: unitCost,
      marginal_cost: marginalCost,
      year_sorties: dynCost.sorties,
      annual_total_cost: dynCost.annualTotalCost,
      per_trip_battery: dynCost.perTripBattery,
      group_quote: split ? order.extra.groupQuote ?? null : estRevenue,
      est_revenue: estRevenue,
      est_margin: estMargin,
      dist_m: Math.round(distFrom),
      leg_m: Math.round(legDist),
      dijkstra_dist_m: dijkstraDistM,
      incremental_dist_m: incrementalDistM,
      dijkstra_detoured: detoured,
      is_piggyback: isPiggyback,
      is_downlink_piggyback: isDownlinkPiggyback,
      battery: Math.round(d.battery),
      battery_cycles: cycles,
      is_aged: isAged,
      aged_penalty: agedPenalty,
      need_pct: Math.round(need),
      cost_score: 0,
      path_score: 0,
      total_score_100: 0,
      score: 0,
      _hardPass: hardPass,
      _opScore: 0,
      reject,
      businessOverrideEligible,
      compliance: {
        ok: complianceOk,
        purpose: { ok: purposeCheck.ok, status: purposeCheck.status, label: '用途清单', detail: purposeCheck.reason },
        airspace: { ok: airspaceOk, status: airspaceOk ? 'pass' : 'hold', label: '适飞空域', detail: airspaceDetail },
        realname: {
          ok: realnameOk,
          status: realnameOk ? 'pass' : 'blocked',
          label: 'UOM实名/持证',
          uomRegistered: uomOk,
          uomRegNo: prof.uomRegNo || '',
          pilotCertified: certOk,
          pilotCertNo: prof.pilotCertNo || '',
          detail: realnameDetail,
        },
      },
      gates: {
        compliance: { ok: complianceOk, label: '合规闸门', detail: complianceDetail },
        radius: { ok: g1Ok, label: '作业半径', detail: `${(maxEndpointDist / 1000).toFixed(2)}/${prof.radiusKm}km` },
        payload: { ok: g2Ok, label: '机型载荷', detail: `${weightKg}/${prof.maxPayloadKg}kg` },
        battery: { ok: g3Ok, label: '电池电量', detail: `${Math.round(d.battery)}% (需${Math.round(minNeed)}%)` },
        schedule: { ok: g4Ok, label: '档期冲突', detail: scheduleReason },
        cost: { ok: g5Ok, label: '核算成本门槛', detail: hasCost && hasQuote
          ? `核算成本 ¥${unitCost.toFixed(1)}（电${varCost.electricity}+飞手${varCost.pilot}+装卸${varCost.handling}+电池${varCost.battery}）· 单趟净收 ${estMargin >= 0 ? '+' : ''}¥${estMargin.toFixed(2)} · 边际成本 ¥${marginalCost.toFixed(2)}(0.6) + Dijkstra${detoured ? '绕飞' : '最短'} ${(incrementalDistM / 1000).toFixed(2)}km(0.4)${isDownlinkPiggyback ? '·回程顺路' : isPiggyback ? '·顺路叠加' : ''}${estMargin >= 0 && !g5Ok ? ' · 同组存在低于门槛架次' : ''}`
          : hasCost ? '缺少整单报价或架次分摊' : '机型成本模型未就绪' },
      },
    });
  }

  // 对通过前 4 项硬约束的合格机队，做 0.6 边际成本归一化 + 0.4 Dijkstra 路径顺路归一化打分
  const pool = cands.filter((c) => c._hardPass);
  const normBase = pool.length ? pool : cands;
  const mcValues = normBase.map((c) => c.marginal_cost);
  const pathValues = normBase.map((c) => c.incremental_dist_m);
  const minMC = Math.min(...mcValues);
  const maxMC = Math.max(...mcValues);
  const minPath = Math.min(...pathValues);
  const maxPath = Math.max(...pathValues);

  for (const c of cands) {
    const rawCostNorm = maxMC > minMC
      ? 0.35 + 0.65 * (1 - (c.marginal_cost - minMC) / (maxMC - minMC))
      : 0.92;
    const rawPathNorm = maxPath > minPath
      ? 0.30 + 0.70 * (1 - (c.incremental_dist_m - minPath) / (maxPath - minPath))
      : (c.is_piggyback ? 0.96 : 0.88);
    const costNorm = Math.max(0, Math.min(1, rawCostNorm));
    const pathNorm = Math.max(0, Math.min(1, rawPathNorm));
    const weighted = Math.max(0.01, Math.min(1, 0.60 * costNorm + 0.40 * pathNorm - c.aged_penalty * 0.15));
    c.cost_score = Number((costNorm * 100).toFixed(1));
    c.path_score = Number((pathNorm * 100).toFixed(1));
    c.total_score_100 = Number((weighted * 100).toFixed(1));
    c._opScore = weighted;
    c.score = c.reject ? 0 : Number(weighted.toFixed(3));
    c.algo_highlight = c.is_downlink_piggyback
      ? `回程顺路搭载 · 增量 ${(c.incremental_dist_m / 1000).toFixed(2)}km · 成本${c.cost_score}×0.6 + 路径${c.path_score}×0.4`
      : c.is_piggyback
        ? `顺路叠加增量 ${(c.incremental_dist_m / 1000).toFixed(2)}km · 成本${c.cost_score}×0.6 + 路径${c.path_score}×0.4`
        : `Dijkstra${c.dijkstra_detoured ? '绕禁飞区' : '最短路'} ${(c.dijkstra_dist_m / 1000).toFixed(2)}km · 成本${c.cost_score}×0.6 + 路径${c.path_score}×0.4`;
  }

  cands.sort((a, b) => {
    const rank = (c) => (!c.reject ? 2 : c.businessOverrideEligible ? 1 : 0);
    const dr = rank(b) - rank(a);
    if (dr !== 0) return dr;
    if (!a.reject) return b.score - a.score;
    return (b._opScore || 0) - (a._opScore || 0);
  });
  for (const c of cands) {
    delete c._opScore;
    delete c._hardPass;
  }
  return cands;
}

async function getDispatchOrder(orderId) {
  const order = state.orders.find((o) => o.id === orderId);
  if (order) return order;
  const [stored] = await query('SELECT status FROM delivery_order WHERE id=?', [orderId]);
  if (!stored) throw Object.assign(new Error('订单不存在'), { statusCode: 404 });
  assertPendingOrder(stored);
  throw dispatchConflict('待确认订单尚未载入，请稍后重试');
}

function assertPendingOrder(order) {
  if (order.status === 'delivered') throw dispatchConflict('订单已送达，不可再次派单');
  if (order.status === 'cancelled') throw dispatchConflict('订单已取消，不可撮合或派单');
  if (order.status !== 'pending') throw dispatchConflict(`订单当前状态不可派单：${order.status}`);
  if (order._assigning || order._updatingControl || order._splitting) throw dispatchConflict('订单正在更新，请稍后重试');
}

async function updatePendingControl(order, changes) {
  assertPendingOrder(order);
  const { confirmStatus, hold, dispatchMode } = { ...order, ...changes };
  order._updatingControl = true;
  try {
    await order._insertPromise;
    const updated = await query(
      "UPDATE delivery_order SET confirm_status=?, dispatch_hold=?, dispatch_mode=? WHERE id=? AND status='pending'",
      [confirmStatus, Number(hold), dispatchMode, order.id]
    );
    if (!updated.affectedRows) throw dispatchConflict('订单状态已变化，请刷新');
    Object.assign(order, { confirmStatus, hold, dispatchMode });
    state.automaticMatchFailures.delete(order);
  } finally {
    delete order._updatingControl;
  }
}

function pendingSortieIds(members, order, confirmAll) {
  if (confirmAll) {
    const progress = summarizeFulfillment(members);
    if (members.length !== progress.sortieCount || progress.cancelledCount) {
      throw dispatchConflict('合运架次不完整或已取消，不能整单派出');
    }
  }
  const ids = members.filter((member) => member.status === 'pending' && (confirmAll || member.confirm_status === 'confirmed'))
    .map((member) => member.id);
  if (!ids.includes(order.id)) throw dispatchConflict('订单状态已变化，请刷新');
  return ids;
}

async function writeQueuedSorties(tx, ids, mode) {
  if (!ids.length) return;
  await tx(
    `UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=0, dispatch_mode=COALESCE(?, dispatch_mode)
     WHERE id IN (${ids.map(() => '?').join(',')}) AND status='pending'`, [mode ?? null, ...ids]
  );
}

function markQueuedSorties(ids, mode) {
  for (const member of state.orders) {
    if (member.status === 'pending' && ids.includes(member.id)) {
      Object.assign(member, { confirmStatus: 'confirmed', hold: false, aborted: false, reason: null, dispatchMode: mode ?? member.dispatchMode });
      state.automaticMatchFailures.delete(member);
    }
  }
}

async function releaseOrderHold(orderId, mode, { confirmAll = false } = {}) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw dispatchConflict('请先人工确认订单');
  if (requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能放行');
  const purpose = evaluateCargoPurpose(order);
  if (!purpose.ok) throw dispatchConflict(purpose.reason);
  if (mode != null && !['auto', 'confirm_b'].includes(mode)) throw dispatchConflict('未知派单模式');

  const groupId = order.extra?.splitGroupId;
  let releasedIds;
  if (groupId) {
    const pendingMembers = state.orders.filter((member) => member.status === 'pending' && member.extra?.splitGroupId === groupId);
    pendingMembers.forEach(assertPendingOrder);
    for (const member of pendingMembers) member._updatingControl = true;
    try {
      releasedIds = await orderTransaction(async (tx) => {
        const members = await getOrderGroup(tx, order.id, { lock: true });
        const ids = pendingSortieIds(members, order, confirmAll);
        await writeQueuedSorties(tx, ids, mode);
        return ids;
      });
      markQueuedSorties(releasedIds, mode);
    } finally {
      for (const member of pendingMembers) delete member._updatingControl;
    }
  } else {
    await updatePendingControl(order, { hold: false, dispatchMode: mode ?? order.dispatchMode });
    Object.assign(order, { aborted: false, reason: null });
    releasedIds = [orderId];
  }
  return { ok: true, orderId, status: order.status, mode: order.dispatchMode, queuedCount: releasedIds.length };
}

function checkDispatchCandidate(candidate, businessOverride = false) {
  if (!candidate) throw dispatchConflict('指定机体未通过派单校核');
  if (businessOverride && !candidate.businessOverrideEligible) {
    throw dispatchConflict(candidate.reject || '仅前四项达标、第五项因毛利未达标时可经营特批');
  }
  if (!businessOverride && candidate.reject) throw dispatchConflict(candidate.reject);
}

async function assign(d, order, elapsed, mode = 'auto', { queueGroup = false, allowHeld = true, businessOverride = false, companions = [], mergedKm = null } = {}) {
  if (state.weatherMeltdown.active) throw dispatchConflict('当前处于气象熔断状态，禁止派单');
  if (!d) throw new AppError('指定机体不存在', 404);
  if (d.manual || d.phase === 'manual') {
    throw new AppError(`互斥锁保护：${d.id} 正由 D岗人工驾驶中，平台不可抢控`, 409);
  }
  assertPendingOrder(order);
  if (!companions.length && order.confirmStatus !== 'confirmed') throw new AppError('订单尚未确认', 409);
  if (d.phase !== 'idle' || d._assigning) throw new AppError('指定机体当前不可派单', 409);
  if (!['auto', 'confirm_b'].includes(mode)) throw new AppError('未知派单模式', 400);
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  if (!from || !to) throw new AppError('起终点不存在: ' + order.from_port, 404);

  const taskId = 'T' + randomUUID().replaceAll('-', '').slice(0, 22);
  const distToPickup = haversine(d.lat, d.lon, from.lat, from.lon);
  const approachNeeded = distToPickup > 40 && order.from_port !== order.to_port;
  const legEstimateM =
    (approachNeeded ? distToPickup : 0) +
    haversine(from.lat, from.lon, to.lat, to.lon);
  const flightMs = Math.max(15000, Math.round(
    (legEstimateM / CRUISE_MPS + (approachNeeded ? 60 : 30)) / (state.timeScale || 1) * 1000
  ));
  const confirmationMs = mode === 'confirm_b' ? B_CONFIRM_MS : 0;

  let chosen;
  let reason;
  let plannedArrival;
  let queuedIds = [];
  const finished = Promise.withResolvers();
  for (const member of companions) {
    assertPendingOrder(member);
    if (requiresPayment(member)) throw dispatchConflict('副单尚未支付');
  }
  const stops = companions.map(member => ({orderId: member.id, taskId: 'T' + randomUUID().replaceAll('-', '').slice(0,22)}));
  for (const member of companions) member._assigning = true;
  order._assigning = true;
  d._assigning = finished.promise;
  try {
    await Promise.all([order,...companions].map(o=>o._insertPromise));
    await orderTransaction(async (tx) => {
      if (companions.length) {
        await tx("UPDATE delivery_order SET confirm_status='confirmed' WHERE id=? AND status='pending'",[order.id]);
      }
      const members = await getOrderGroup(tx, order.id, { lock: true });
      const stored = members.find((member) => member.id === order.id);
      if (stored?.status !== 'pending' || stored.confirm_status !== 'confirmed'
        || (!allowHeld && (stored.dispatch_hold || (stored.dispatch_mode && stored.dispatch_mode !== mode)))
        || Number(stored.weight_kg) !== Number(order.weight_kg)
        || stored.from_port !== order.from_port || stored.to_port !== order.to_port
        || (stored.extra.splitGroupId ?? null) !== (order.extra?.splitGroupId ?? null)) {
        throw dispatchConflict('订单状态已变化，当前不可派单');
      }
      const [modelCosts, droneYearSorties] = await Promise.all([
        loadModelCostMap(tx),
        loadYearSortiesByDrone(tx),
      ]);
      // 拼载只飞一次。主单与副单的独立报价保留给结算，五约束和成本按整架次计算。
      const flight = [order, ...companions];
      const scoredOrder = { ...order, confirmStatus: 'confirmed', extra: stored.extra };
      if (companions.length) {
        if (!Number.isFinite(mergedKm)) throw dispatchConflict('缺少拼载航程');
        scoredOrder.weight_kg = flight.reduce((sum, member) => sum + Number(member.weight_kg), 0);
        const amount = flight.reduce((sum, member) => sum + orderQuote(member, state.ports), 0);
        scoredOrder.extra = { ...stored.extra, amount: Number(amount.toFixed(2)) };
      }
      const candidates = scoreCandidates(scoredOrder, { modelCosts, droneYearSorties, mergedKm, reservedDroneId: d.id, mode });
      chosen = candidates.find((item) => item.drone === d.id);
      checkDispatchCandidate(chosen, businessOverride);
      if (stored.extra.paymentRequired) {
        const primary = members.find((member) => Number(member.extra.splitIdx) === 1) ?? stored;
        const [payment] = await tx("SELECT id FROM miniapp_payment WHERE order_id=? AND status='succeeded'", [primary.id]);
        if (!payment) throw dispatchConflict('订单尚未支付，不能派单');
      }
      if (queueGroup && order.extra?.splitGroupId) {
        const ids = pendingSortieIds(members, order, true);
        queuedIds = ids.filter((id) => id !== order.id);
        await writeQueuedSorties(tx, queuedIds, mode);
      }
      reason = `距离 ${chosen.dist_m} m，电量 ${chosen.battery}%，预计耗电 ${chosen.need_pct}%${chosen.is_aged ? '（老年机）' : ''}`;
      if (businessOverride) reason = `经营特批 · ${chosen.reject} · 预计毛利 ¥${chosen.est_margin.toFixed(2)} · ${reason}`;
      const updated = await tx(
        `UPDATE delivery_order SET status='assigned', dispatch_hold=0, dispatch_mode=?,
         extra=JSON_SET(COALESCE(extra, JSON_OBJECT()), '$.workloadKm', ?, '$.workloadModel', ?, '$.assignedAt', UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000)
         WHERE id=? AND status='pending' AND confirm_status='confirmed'`,
        [mode, chosen.workloadKm, chosen.model || d.model || 'DJI T100S', order.id]
      );
      if (!updated.affectedRows) throw dispatchConflict('订单状态已变化，当前不可派单');
      // DB compare-and-swap rejects a drone claimed since this simulation last observed it.
      const claimed = await tx(`UPDATE drone SET status=?, current_task_id=?
        WHERE id=? AND status <> 'fault' AND (current_task_id IS NULL OR current_task_id=?)`,
      [mode === 'confirm_b' ? 'idle' : 'loading', taskId, d.id, d.persistedTaskId ?? null]);
      if (claimed.affectedRows !== 1) throw dispatchConflict('指定机体已有新任务，请刷新后重试');
      const now = Date.now();
      plannedArrival = new Date(now + confirmationMs + flightMs);
      await tx(
        'INSERT INTO task (id,order_id,drone_id,status,planned_depart,planned_arrive) VALUES (?,?,?,?,?,?)',
        [taskId, order.id, d.id, 'assigned', new Date(now + confirmationMs), plannedArrival]
      );
      await tx(
        'INSERT INTO dispatch_decision (ts,order_id,task_id,chosen_drone,candidates,elapsed_ms,reason) VALUES (?,?,?,?,?,?,?)',
        [new Date(), order.id, taskId, d.id, JSON.stringify(candidates), Math.max(elapsed, 1), reason]
      );
      for (const member of flight) {
        if (member.extra?.faultAt && member.extra.replacementFor !== d.id) {
          await tx("UPDATE delivery_order SET extra=JSON_SET(extra,'$.replacementMs',?,'$.replacedAt',?) WHERE id=?",
            [Math.max(0, now - Number(member.extra.faultAt)), now, member.id]);
        }
      }
      await recordDispatch(tx, taskId, flight, chosen);
      if (companions.length || order.extra?.mergedFlightId) {
        await tx("UPDATE delivery_order SET extra=JSON_SET(extra, '$.mergedFlightId', ?, '$.flightWeightKg', ?, '$.flightRevenue', ?) WHERE id=?",
          [taskId, scoredOrder.weight_kg, chosen.est_revenue, order.id]);
      }
      for (const [i, member] of companions.entries()) {
        const update = await tx("UPDATE delivery_order SET status='assigned', confirm_status='confirmed', dispatch_hold=0, dispatch_mode=?,extra=JSON_SET(COALESCE(extra,JSON_OBJECT()), '$.mergedFlightId', ?, '$.flightWeightKg', ?, '$.flightRevenue', ?, '$.workloadKm', ?, '$.workloadModel', ?, '$.assignedAt', UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000) WHERE id=? AND status='pending' AND weight_kg=? AND from_port=? AND to_port=?",
          [mode,taskId, scoredOrder.weight_kg, chosen.est_revenue, chosen.workloadKm, chosen.model, member.id, member.weight_kg, member.from_port, member.to_port]);
        if (!update.affectedRows) throw dispatchConflict('拼单已被其他任务占用');
        await tx('INSERT INTO task (id,order_id,drone_id,status,planned_depart,planned_arrive) VALUES (?,?,?,?,?,?)',
          [stops[i].taskId, member.id, d.id,'assigned', new Date(now + confirmationMs), plannedArrival]);
      }
      const latest = scoreCandidates(scoredOrder, { modelCosts, droneYearSorties, mergedKm, reservedDroneId: d.id, mode }).find((item) => item.drone === d.id);
      checkDispatchCandidate(latest, businessOverride);
      if (order.status !== 'pending') throw dispatchConflict('派单期间订单状态变化，请重新校核');
    });
  } finally {
    for (const member of companions) delete member._assigning;
    delete order._assigning;
    delete d._assigning;
    finished.resolve();
  }

  order.hold = false;
  state.automaticMatchFailures.delete(order);
  order.confirmStatus = 'confirmed';
  order.dispatchMode = mode;
  order.assignedDrone = d.id;
  order.extra = { ...order.extra, workloadKm: chosen.workloadKm, workloadModel: chosen.model || d.model || 'DJI T100S' };
  order.etaTargetAt = deliveryDueAt(order, plannedArrival);
  order.etaAlerted = false;
  order.bConfirmed = false;
  order.bConfirmedAt = null;
  markQueuedSorties(queuedIds, mode);

  if(companions.length||order.extra?.mergedFlightId){
    const flight = [order, ...companions];
    const flightWeightKg = flight.reduce((sum, m) => sum + Number(m.weight_kg), 0);
    for (const member of flight) member.extra = { ...member.extra, mergedFlightId: taskId, flightWeightKg, flightRevenue: chosen.est_revenue,
      workloadKm: chosen.workloadKm, workloadModel: chosen.model };
  }
  d.dispatchMode = mode;
  d.loadedStops = stops;
  d.mergeIds = stops.length ? [order.id,...stops.map(s=>s.orderId)] : [];
  d.extraPickups = [...new Set(companions.map(o=>o.from_port).filter(id=>id!==order.from_port))];
  for(const member of companions) Object.assign(member, {status:'assigned', assignedDrone:d.id, hold:false, confirmStatus:'confirmed',dispatchMode:mode});
  d.stage = approachNeeded ? 'to_pickup' : 'to_dest';
  d.taskId = taskId;
  d.persistedTaskId = taskId;
  d.orderId = order.id;
  d.fromId = order.from_port;
  d.toId = order.to_port;
  d.from = { lon: from.lon, lat: from.lat };
  d.to = { lon: from.lon, lat: from.lat };
  d.payloadLoaded = d.stage === 'to_dest';
  d.hatchLocked = true;

  if (mode === 'confirm_b') {
    order.status = 'awaiting_b';
    order.confirmDeadlineAt = Date.now() + B_CONFIRM_MS;
    order.confirmTimeoutAlerted = false;
    d.phase = 'awaiting_b';
    d.timer = 0;
  } else {
    order.status = 'assigned';
    d.phase = 'loading';
    d.timer = 4;
  }

  state.stats.dispatched++;
  state.stats.lastElapsedMs = Math.max(elapsed, 1);
  state.stats.totalMatchMs += state.stats.lastElapsedMs;
  state.stats.matchCount++;

  logEvent('dispatch', 1, d.id, { order: order.id, mode, reason });

  return {
    taskId, drone: d.id, order: order.id, mode, queuedCount: queuedIds.length,
    ...(businessOverride ? { businessOverride: true, estimatedMargin: chosen.est_margin } : {}),
  };
}

function preflightChecks(order, drone) {
  const profile = state.profiles.get(order.assignedDrone);
  // 放行时重新规划整架次，包含异地取货、每个卸货点与最后一次返航。
  const remaining = (drone?.loadedStops || []).map(stop => state.orders.find(o => o.id === stop.orderId));
  const flight = [order, ...remaining];
  const points = [
    drone, state.ports.get(order.from_port),
    ...(drone?.extraPickups || []).map(id => state.ports.get(id)),
    ...flight.map(o => state.ports.get(o?.to_port)), drone?.home,
  ];
  const hasRoute = points.every(Boolean) && flight.every(Boolean);
  let routeDistM = 0;
  let needPct = 0;
  let durationMs = 0;
  let nfzRouteOk = hasRoute;
  let detoured = false;
  let blockedZone = null;
  if (hasRoute) {
    let totalM = 0;
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1], to = points[i];
      if (Math.abs(from.lat - to.lat) < 1e-6 && Math.abs(from.lon - to.lon) < 1e-6) continue;
      const leg = planSafePath(from, to, { allowStartInside: false });
      nfzRouteOk &&= leg.ok;
      detoured ||= leg.detoured;
      blockedZone ||= leg.zone;
      totalM += leg.distM;
      if (i < points.length - 1) routeDistM = totalM * DISTANCE_SCALE;
    }
    needPct = plannedBatteryUse(totalM);
    if (remaining.length) needPct = Math.ceil(needPct);
    durationMs = Math.ceil((totalM / CRUISE_MPS + (remaining.length ? 90 : 60)) * 1000);
  }
  const battery = Number(drone?.battery);
  const healthScore = Number(profile?.healthScore ?? 0);
  const windMps = state.weatherMeltdown.active ? 12 : 2.4;
  const reserve = remaining.length ? Math.max(8, state.mergeMinBatteryPct ?? 20) : 8;
  const batteryOk = hasRoute && battery >= Math.max(25, needPct + reserve);
  const healthOk = profile?.reviewStatus === 'approved' && healthScore >= B_MIN_HEALTH
    && drone?.phase !== 'fault' && !drone?._faulting && !state.reviewingDrones.has(drone?.id);
  const windOk = windMps <= 10;
  const nfzClear = hasRoute && nfzRouteOk && !state.weatherMeltdown.active;
  const blockers = [];
  if (!batteryOk) blockers.push('电量校验未通过');
  if (!healthOk) blockers.push('机体健康或准入校验未通过');
  if (!windOk) blockers.push('风速超限');
  const nfzNote = nfzClear
    ? (detoured ? '已规划绕飞禁飞区安全航线' : '航线空域净空')
    : !hasRoute ? '缺少完整航线'
    : state.weatherMeltdown.active ? '气象熔断停飞'
    : blockedZone ? `起降点位于禁飞区 ${blockedZone.name}` : '无可行绕飞禁飞区航线';
  if (!nfzClear) blockers.push(nfzNote);
  const now = Date.now();
  const operation = hasRoute
    ? [...new Set(flight.flatMap(member => operatingBlockers(member, drone, profile, durationMs, now)))]
    : [];
  blockers.push(...operation);
  return {
    routeDistM: Math.round(routeDistM),
    estBatteryPct: Math.round(needPct),
    batteryPct: Number.isFinite(battery) ? Number(battery.toFixed(1)) : 0,
    batteryOk, healthScore, healthOk, windMps, windOk, nfzClear,
    nfzNote,
    operationOk: hasRoute && operation.length === 0,
    operationNote: operation.join('；'),
    preflightOk: blockers.length === 0,
    preflightBlockers: blockers,
  };
}

async function confirmByB(orderId, actor = 'B', taskId) {
  if (!['B', 'C'].includes(actor)) throw new AppError('未知放行岗位', 400);
  const order = await getDispatchOrder(orderId);
  const d = state.drones.get(order.assignedDrone);
  const check = () => {
    if (order.status !== 'awaiting_b' || !d || d.orderId !== orderId || d.phase !== 'awaiting_b' || d.manual) {
      throw dispatchConflict('订单当前不处于待 D 岗安检状态');
    }
    if (taskId && d.taskId !== taskId) throw dispatchConflict('执飞任务已更新，请核对最新安检卡片');
    const safety = preflightChecks(order, d);
    if (!safety.preflightOk) throw dispatchConflict(`安检未通过：${safety.preflightBlockers.join('、')}`);
  };
  check();
  if (d._confirming) throw dispatchConflict('安检放行正在处理中');
  d._confirming = true;
  try {
    await transaction(async (tx) => {
      const [dbOrder] = await tx('SELECT status, dispatch_mode FROM delivery_order WHERE id=? FOR UPDATE', [orderId]);
      if (dbOrder?.status !== 'assigned' || dbOrder.dispatch_mode !== 'confirm_b') {
        throw dispatchConflict('订单状态已变化，不能放行');
      }
      check();
      const updated = await tx("UPDATE drone SET status='loading' WHERE id=? AND current_task_id=?", [d.id, d.taskId]);
      if (!updated.affectedRows) throw dispatchConflict('执飞任务已变化，不能放行');
      if (actor === 'C') await tx("UPDATE delivery_order SET dispatch_mode='auto' WHERE id=?", [orderId]);
      check();
    });
    check();
  } finally {
    delete d._confirming;
  }
  flagConfirmationTimeout(order, Date.now());
  order.status = 'assigned';
  order.confirmTimeoutAlerted = false;
  if (actor === 'B') {
    order.bConfirmed = true;
    order.bConfirmedAt = Date.now();
  } else {
    order.dispatchMode = 'auto';
    d.dispatchMode = 'auto';
  }
  d.phase = 'loading';
  d.timer = 2;
  logEvent('dispatch', 1, d.id, { order: order.id, action: actor === 'B' ? 'b_safety_pass' : 'c_override_auto' });
  return { ok: true, orderId, drone: d.id, bConfirmed: !!order.bConfirmed };
}

async function switchToAuto(orderId) {
  return confirmByB(orderId, 'C');
}

function getMaxApprovedPayloadKg() {
  return Math.max(
    30,
    ...[...state.profiles.values()]
      .filter((p) => p.reviewStatus === 'approved')
      .map((p) => Number(p.maxPayloadKg) || 30)
  );
}

function allocateBalancedWeights(totalKg, capacities) {
  const totalHundredths = Math.round(totalKg * 100);
  const sumCap = capacities.reduce((s, c) => s + c, 0);
  if (!capacities.length || sumCap <= 0) return [];
  const raw = capacities.map((cap) => {
    const share = (totalHundredths * cap) / sumCap;
    return Math.min(Math.round(cap * 100), Math.floor(share));
  });
  let rem = totalHundredths - raw.reduce((s, x) => s + x, 0);
  while (rem > 0) {
    let progressed = false;
    const order = capacities
      .map((cap, idx) => ({ idx, ratio: raw[idx] / Math.max(1, cap * 100), capH: Math.round(cap * 100) }))
      .sort((a, b) => a.ratio - b.ratio);
    for (const item of order) {
      if (rem <= 0) break;
      if (raw[item.idx] < item.capH) {
        raw[item.idx] += 1;
        rem -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return raw.map((h) => Number((h / 100).toFixed(2)));
}

function optimizeSplitPlan(order, { modelCosts = state.modelCosts, requestedBatches = null } = {}) {
  const t0 = performance.now();
  const purposeCheck = evaluateCargoPurpose(order);
  if (!purposeCheck.ok) {
    throw dispatchConflict(purposeCheck.reason);
  }
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  const totalKg = Number(order.weight_kg || 0);
  const maxCap = getMaxApprovedPayloadKg();
  const minRequiredBatches = Math.max(2, Math.ceil(totalKg / Math.max(1, maxCap)));
  let targetBatches = null;
  if (requestedBatches != null && requestedBatches !== '') {
    const parsed = Math.trunc(Number(requestedBatches));
    if (!Number.isInteger(parsed) || parsed < 2 || parsed > 8) {
      throw dispatchConflict('指定拆单批次数须为 2–8 之间的整数');
    }
    if (parsed < minRequiredBatches) {
      throw dispatchConflict(`载重 ${totalKg}kg 超过单机上限 ${maxCap}kg，至少需拆为 ${minRequiredBatches} 批次（当前指定 ${parsed} 批不满足载荷硬约束）`);
    }
    targetBatches = parsed;
  }
  const now = Date.now();
  const deliveryPlan = from && to
    ? planSafePath(from, to, { allowStartInside: false })
    : { ok: true, blocked: false, distM: 0, detoured: false };
  const rawLegDist = from && to
    ? (deliveryPlan.ok ? deliveryPlan.distM : haversine(from.lat, from.lon, to.lat, to.lon))
    : 0;
  const legDistM = Math.round(rawLegDist * DISTANCE_SCALE);

  const fleetEvaluated = [];
  for (const d of state.drones.values()) {
    const prof = state.profiles.get(d.id) || {
      model: d.model || 'DJI T100S',
      maxPayloadKg: 50,
      reviewStatus: 'approved',
      radiusKm: 12.0,
      batteryCycles: 80,
    };
    const capKg = Math.max(10, Number(prof.maxPayloadKg || 30));
    const modelParam = resolveModelCostParam(prof.model || d.model, modelCosts);
    const dynCost = calcDroneDynamicCost(modelParam, 0);
    const approachPlan = from
      ? ((Math.abs(d.lat - from.lat) < 1e-6 && Math.abs(d.lon - from.lon) < 1e-6)
        ? { ok: true, blocked: false, distM: 0, detoured: false }
        : planSafePath({ lat: d.lat, lon: d.lon }, from, { allowStartInside: false }))
      : { ok: true, blocked: false, distM: 0, detoured: false };
    const returnPlan = to && d.home
      ? ((Math.abs(to.lat - d.home.lat) < 1e-6 && Math.abs(to.lon - d.home.lon) < 1e-6)
        ? { ok: true, blocked: false, distM: 0, detoured: false }
        : planSafePath(to, d.home, { allowStartInside: false }))
      : { ok: true, blocked: false, distM: 0, detoured: false };

    const rawDistFrom = from ? (approachPlan.ok ? approachPlan.distM : haversine(d.lat, d.lon, from.lat, from.lon)) : 0;
    const rawHomeToFrom = from && d.home ? haversine(d.home.lat, d.home.lon, from.lat, from.lon) : 0;
    const rawHomeToTo = to && d.home ? haversine(d.home.lat, d.home.lon, to.lat, to.lon) : 0;
    const rawReturnDist = returnPlan.ok ? returnPlan.distM : rawHomeToTo;
    const rawTotal = rawDistFrom + rawLegDist + rawReturnDist;
    const distFromM = Math.round(rawDistFrom * DISTANCE_SCALE);
    const maxEndM = Math.max(Math.max(rawHomeToFrom, rawHomeToTo) * DISTANCE_SCALE, Number(order.extra?.operationRadiusKm || 0) * 1000);
    const maxRadiusM = (prof.radiusKm || 12.0) * 1000;
    const needPct = Math.round(plannedBatteryUse(rawTotal));
    const minNeed = Math.max(25, needPct + 8);
    const durationMs = Math.ceil((rawTotal / CRUISE_MPS + 60) * 1000);
    const blockers = operatingBlockers(order, d, prof, durationMs, now);
    if (state.weatherMeltdown.active) blockers.push('气象熔断停飞');
    if (prof.reviewStatus !== 'approved' || state.reviewingDrones.has(d.id)) blockers.push('A岗未准入');
    if (prof.uomRegistered === false || prof.pilotCertified === false) blockers.push('未完成UOM实名/无操控员证');
    if (!deliveryPlan.ok || !approachPlan.ok || !returnPlan.ok) blockers.push('禁飞区阻断');
    if (d.manual || d.phase === 'manual') blockers.push('D岗驾驶锁定');
    else if (d.maintenanceFrozen || d.faultFrozen || d.phase === 'fault' || d._faulting) blockers.push('故障/检修冻结');
    else if (d.phase === 'landed') blockers.push('外场迫降待回巢');
    else if (d.phase !== 'idle' || d._assigning) blockers.push('档期占用/忙');

    const posOk = maxEndM <= maxRadiusM && deliveryPlan.ok && approachPlan.ok && returnPlan.ok;
    const batOk = d.battery >= minNeed;
    const slotOk = blockers.length === 0;
    const marginalCost = Number((dynCost.perTripBattery + ((distFromM + legDistM) / 1000) * 0.92).toFixed(2));
    fleetEvaluated.push({
      droneId: d.id,
      model: prof.model || d.model,
      maxPayloadKg: capKg,
      distFromM,
      legDistM,
      marginalCost,
      batteryPct: Math.round(d.battery),
      needPct: minNeed,
      posOk,
      batOk,
      slotOk,
      slotDetail: slotOk ? '当前时段空闲·排班与空域通过' : blockers[0],
      detoured: Boolean(deliveryPlan.detoured || approachPlan.detoured || returnPlan.detoured),
      eligible: posOk && batOk && slotOk,
      rankCost: marginalCost + distFromM * 0.004,
    });
  }

  const eligible = fleetEvaluated.filter((x) => x.eligible).sort((a, b) => a.rankCost - b.rankCost);
  const topPool = eligible.slice(0, 12);
  let bestCombo = null;
  let bestObjective = Infinity;
  const maxK = Math.min(8, topPool.length);

  function searchCombo(start, targetK, picked, sumCap) {
    if (picked.length === targetK) {
      if (sumCap + 1e-6 < totalKg) return;
      const weights = allocateBalancedWeights(totalKg, picked.map((p) => p.maxPayloadKg));
      const ratios = picked.map((p, i) => weights[i] / p.maxPayloadKg);
      const meanR = ratios.reduce((s, r) => s + r, 0) / ratios.length;
      const spread = Math.max(...ratios) - Math.min(...ratios);
      const costSum = picked.reduce((s, p) => s + p.marginalCost, 0);
      const approachKmSum = picked.reduce((s, p) => s + p.distFromM / 1000, 0);
      const batBonus = picked.reduce((s, p) => s + (100 - p.batteryPct) * 0.05, 0);
      const objective = costSum * 0.6 + approachKmSum * 4.5 + spread * 40 + Math.abs(meanR - 0.72) * 8 + batBonus;
      if (objective < bestObjective) {
        bestObjective = objective;
        bestCombo = { picked: [...picked], weights };
      }
      return;
    }
    const needMore = targetK - picked.length;
    if (topPool.length - start < needMore) return;
    for (let i = start; i <= topPool.length - needMore; i++) {
      picked.push(topPool[i]);
      searchCombo(i + 1, targetK, picked, sumCap + topPool[i].maxPayloadKg);
      picked.pop();
    }
  }

  if (targetBatches != null) {
    if (targetBatches <= topPool.length) {
      searchCombo(0, targetBatches, [], 0);
    }
  } else {
    const autoMaxK = Math.min(6, topPool.length);
    for (let k = 2; k <= autoMaxK; k++) {
      searchCombo(0, k, [], 0);
      if (bestCombo) break; // 在满足四约束的前提下优先最小可行架次数，并在该架次内全局组合寻优
    }
  }

  let assignments = [];
  let weights = [];
  let fullyCovered = Boolean(bestCombo);

  if (bestCombo) {
    weights = bestCombo.weights;
    assignments = bestCombo.picked.map((p, idx) => {
      const assignedKg = weights[idx];
      const loadPct = Math.round((assignedKg / p.maxPayloadKg) * 100);
      return {
        sortieIdx: idx + 1,
        droneId: p.droneId,
        model: p.model,
        maxPayloadKg: p.maxPayloadKg,
        assignedKg,
        loadPct,
        distFromM: p.distFromM,
        legDistM: p.legDistM,
        marginalCost: p.marginalCost,
        batteryPct: p.batteryPct,
        needPct: p.needPct,
        detoured: p.detoured,
        constraints: {
          position: { ok: true, label: '当前位置与成本', detail: `距取货点 ${(p.distFromM / 1000).toFixed(2)}km · 边际 ¥${p.marginalCost.toFixed(1)}` },
          battery: { ok: true, label: '剩余电量', detail: `${p.batteryPct}% ≥ 需 ${p.needPct}%` },
          schedule: { ok: true, label: '档期空档', detail: p.slotDetail },
          balance: { ok: true, label: '装载均衡', detail: `${assignedKg} / ${p.maxPayloadKg}kg (${loadPct}%)` },
        },
      };
    });
  } else {
    // 若在线空闲运力总载荷暂不足以一次性全覆盖，按目标架次或最小必要架次均衡拆分并标记待补位运力
    const eachMax = Math.min(45, maxCap);
    const sorties = targetBatches ?? Math.max(2, Math.ceil(totalKg / eachMax));
    const minAvgCap = Math.min(maxCap, Math.ceil(totalKg / sorties));
    const slotCapDefault = Math.max(eachMax, minAvgCap);
    const caps = Array.from({ length: sorties }, (_, idx) => {
      const candidateCap = eligible[idx]?.maxPayloadKg;
      return candidateCap && candidateCap >= minAvgCap ? candidateCap : slotCapDefault;
    });
    weights = allocateBalancedWeights(totalKg, caps);
    assignments = weights.map((assignedKg, idx) => {
      const p = eligible[idx] && eligible[idx].maxPayloadKg >= assignedKg ? eligible[idx] : null;
      const cap = p ? p.maxPayloadKg : caps[idx];
      const loadPct = Math.round((assignedKg / cap) * 100);
      return {
        sortieIdx: idx + 1,
        droneId: p ? p.droneId : `待空档运力#${idx + 1}`,
        model: p ? p.model : '动态排队补位',
        maxPayloadKg: cap,
        assignedKg,
        loadPct,
        distFromM: p ? p.distFromM : 0,
        legDistM,
        marginalCost: p ? p.marginalCost : 0,
        batteryPct: p ? p.batteryPct : 0,
        needPct: p ? p.needPct : 0,
        detoured: Boolean(p?.detoured),
        constraints: {
          position: { ok: Boolean(p), label: '当前位置与成本', detail: p ? `距取货点 ${(p.distFromM / 1000).toFixed(2)}km · 边际 ¥${p.marginalCost.toFixed(1)}` : '等待就近可用运力回巢' },
          battery: { ok: Boolean(p), label: '剩余电量', detail: p ? `${p.batteryPct}% ≥ 需 ${p.needPct}%` : '待充电完成补位' },
          schedule: { ok: Boolean(p), label: '档期空档', detail: p ? p.slotDetail : '拆单入池排队等待空档' },
          balance: { ok: true, label: '装载均衡', detail: `${assignedKg} / ${cap}kg (${loadPct}%)` },
        },
      };
    });
  }

  const ratios = assignments.map((a) => a.loadPct);
  const loadSpreadPct = ratios.length ? Math.max(...ratios) - Math.min(...ratios) : 0;
  const loadBalancePct = Math.max(0, Math.min(100, 100 - loadSpreadPct));
  const elapsedMs = Math.max(1, Number((performance.now() - t0).toFixed(2)));

  return {
    orderId: order.id,
    fromPort: order.from_port,
    toPort: order.to_port,
    fromName: from?.name || order.from_port,
    toName: to?.name || order.to_port,
    originalKg: totalKg,
    maxSinglePayloadKg: maxCap,
    requestedBatches: targetBatches,
    minRequiredBatches,
    sorties: weights.length,
    weights,
    legDistM,
    eligibleCount: eligible.length,
    totalFleetCount: fleetEvaluated.length,
    fullyCovered,
    loadBalancePct,
    elapsedMs,
    elapsedSec: Number((elapsedMs / 1000).toFixed(3)),
    algorithmNote: targetBatches != null
      ? `按终端指令指定拆为 ${weights.length} 批次 · 基于位置成本、剩余电量、档期空档与装载均衡四组约束组合寻优`
      : '非简单除法 · 基于位置成本、剩余电量、档期空档与装载均衡四组约束组合寻优',
    assignments,
  };
}

async function previewSplitOrder(orderId, requestedBatches = null) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  const maxCap = getMaxApprovedPayloadKg();
  const totalKg = Number(order.weight_kg || 0);
  if (order.extra?.splitGroupId) {
    throw dispatchConflict('该订单已完成拆单');
  }
  if (totalKg <= maxCap) {
    throw dispatchConflict(`该订单载重 ${totalKg}kg 未超过运力池单机上限 ${maxCap}kg，无需拆单`);
  }
  const modelCosts = await loadModelCostMap(query);
  state.modelCosts = modelCosts;
  return { ok: true, plan: optimizeSplitPlan(order, { modelCosts, requestedBatches }) };
}

async function autoSplitIfOverweight(order, { plan = null } = {}) {
  if (order.extra?.splitGroupId || order._splitting) return null;
  const maxCap = getMaxApprovedPayloadKg();
  const totalKg = Number(order.weight_kg || 0);
  if (totalKg <= maxCap) return null;

  const opt = plan || optimizeSplitPlan(order);
  const weights = opt.weights;
  const sorties = weights.length;
  const groupId = 'SP' + randomUUID();
  assertPendingOrder(order);
  order._splitting = true;
  try {
    await order._insertPromise;
    const { primaryExtra, children } = await transaction(async (tx) => {
      const [stored] = await tx('SELECT status, extra FROM delivery_order WHERE id=? FOR UPDATE', [order.id]);
      const baseExtra = parseOrderExtra(stored?.extra);
      if (stored?.status !== 'pending' || baseExtra.splitGroupId) throw dispatchConflict('订单状态已变化，不能拆单');
      const groupQuote = orderQuote({ ...order, extra: baseExtra }, state.ports);
      const amounts = allocateSortieRevenue(groupQuote, weights);
      if (!amounts) throw dispatchConflict('整单报价无法分摊');
      const splitExtra = {
        ...baseExtra,
        splitGroupId: groupId,
        totalSorties: sorties,
        originalKg: totalKg,
        splitElapsedMs: opt.elapsedMs,
        splitAt: Date.now(),
        splitLoadBalancePct: opt.loadBalancePct,
        bookingReference: baseExtra.bookingReference ?? order.created_at,
        groupQuote,
        groupMinSortieAmount: Math.min(...amounts),
      };
      const primaryExtra = {
        ...splitExtra,
        splitIdx: 1,
        sortieAmount: amounts[0],
        recommendedDrone: opt.assignments[0]?.droneId || null,
      };
      await tx('UPDATE delivery_order SET weight_kg=?, extra=? WHERE id=?', [weights[0], JSON.stringify(primaryExtra), order.id]);
      const children = [];
      for (let i = 1; i < sorties; i++) {
        const child = {
          id: `${order.id}-${i + 1}`,
          from_port: order.from_port,
          to_port: order.to_port,
          weight_kg: weights[i],
          deadline: order.deadline ?? null,
          paymentStatus: order.paymentStatus,
          priority: order.priority || 'normal',
          status: 'pending',
          confirmStatus: order.confirmStatus || 'confirmed',
          hold: Boolean(order.hold),
          dispatchMode: order.dispatchMode || state.defaultDispatchMode || 'auto',
          extra: {
            ...splitExtra,
            splitIdx: i + 1,
            sortieAmount: amounts[i],
            recommendedDrone: opt.assignments[i]?.droneId || null,
          },
        };
        await tx(
          `INSERT INTO delivery_order
           (id,priority,from_port,to_port,weight_kg,deadline,status,extra,confirm_status,dispatch_hold,dispatch_mode)
           VALUES (?,?,?,?,?,?,'pending',?,?,?,?)`,
          [child.id, child.priority, child.from_port, child.to_port, child.weight_kg, child.deadline, JSON.stringify(child.extra),
            child.confirmStatus, Number(child.hold), child.dispatchMode]
        );
        children.push(child);
      }
      return { primaryExtra, children };
    });
    order.weight_kg = weights[0];
    order.extra = primaryExtra;
    state.orders.unshift(...children);
  } finally {
    delete order._splitting;
  }

  pushAlert(
    'info',
    'SPLIT_DISPATCH',
    `超重单 ${order.id} (${totalKg}kg) 四约束组合寻优拆单`,
    `${order.from_port} → ${order.to_port} 耗时 ${opt.elapsedSec}s 裂变为 ${sorties} 个均衡子单 (${weights.join('/')}kg · 均衡度 ${opt.loadBalancePct}%)`,
    null,
    order.id
  );
  await invalidateReports();
  return opt;
}

async function confirmSplitOrder(orderId, requestedBatches = null) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  const maxCap = getMaxApprovedPayloadKg();
  const totalKg = Number(order.weight_kg || 0);
  if (order.extra?.splitGroupId) {
    return { ok: true, orderId, alreadySplit: true, splitGroupId: order.extra.splitGroupId };
  }
  if (totalKg <= maxCap) {
    throw dispatchConflict(`该订单载重 ${totalKg}kg 未超过运力池单机上限 ${maxCap}kg，无需拆单`);
  }
  const modelCosts = await loadModelCostMap(query);
  state.modelCosts = modelCosts;
  const plan = optimizeSplitPlan(order, { modelCosts, requestedBatches });
  await autoSplitIfOverweight(order, { plan });
  state.automaticMatchFailures.delete(order);
  const mustHoldForPay = requiresPayment(order);
  const targetHold = mustHoldForPay ? true : false;
  if (order.confirmStatus !== 'confirmed' || order.hold !== targetHold) {
    await updatePendingControl(order, { confirmStatus: 'confirmed', hold: targetHold });
  }
  const groupId = order.extra?.splitGroupId;
  if (groupId) {
    const siblings = state.orders.filter((o) => o.id !== order.id && o.extra?.splitGroupId === groupId && o.status === 'pending');
    for (const o of siblings) {
      const sibHold = mustHoldForPay || requiresPayment(o);
      await query(
        "UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=? WHERE id=? AND status='pending'",
        [Number(sibHold), o.id]
      );
      o.confirmStatus = 'confirmed';
      o.hold = sibHold;
    }
  }
  return {
    ok: true,
    orderId,
    splitGroupId: groupId || null,
    sorties: plan.sorties,
    originalKg: totalKg,
    plan,
  };
}

async function tryDispatch() {
  if (state.weatherMeltdown.active) return;
  const now = Date.now();
  if (now - state.lastDispatch < DISPATCH_MS) return;
  state.lastDispatch = now;

  const flying = [...state.drones.values()].filter(
    (d) =>
      d.phase === 'enroute' ||
      d.phase === 'returning' ||
      d.phase === 'loading' ||
      d.phase === 'takeoff' ||
      d.phase === 'awaiting_b' ||
      d.phase === 'awaiting_takeoff'
  ).length;
  if (flying >= MAX_FLYING) return; // 留出预备队，别把机队一次打光

  const pending = state.orders.filter((o) => o.status === 'pending' && !o.hold
    && o.confirmStatus === 'confirmed' && !requiresPayment(o) && !o._assigning && !o._updatingControl && !o._splitting);
  if (!pending.length) return;

  const maxCap = getMaxApprovedPayloadKg();
  for (const order of pending) {
    if (checkBooking(order, now, 0)) {
      state.automaticMatchFailures.delete(order);
      continue;
    }
    if (!order.extra?.splitGroupId && Number(order.weight_kg || 0) > maxCap) {
      const mode = order.dispatchMode || state.defaultDispatchMode;
      state.automaticMatchFailures.set(order, {
        mode,
        reason: `载重 ${order.weight_kg}kg 超出单机最大载重 ${maxCap}kg，请由 C 岗确认拆合多批次执行`,
      });
      continue;
    }
    if (order.status !== 'pending' || order.hold || order._assigning || order._updatingControl || order._splitting) continue;
    const t0 = Date.now();
    const mode = order.dispatchMode || state.defaultDispatchMode;
    const { summary, eligible } = checkAdmission(order);
    if (!summary.ok) {
      state.automaticMatchFailures.set(order, { mode, reason: '合规闸门未通过，请由 C 岗核验' });
      continue;
    }
    const cands = scoreCandidates(order, { mode, eligible });
    const elapsed = Date.now() - t0;
    const best = cands.find((c) => !c.reject);
    if (!best) {
      const operationalCandidate = cands.find(({ gates }) => gates.radius.ok && gates.payload.ok && gates.battery.ok && gates.schedule.ok);
      const firstReason = cands[0]?.reject;
      const sameReason = firstReason && cands.every(({ reject }) => reject === firstReason);
      const reason = operationalCandidate?.reject || (sameReason ? firstReason : '暂无机体同时通过五项约束');
      state.automaticMatchFailures.set(order, { mode, reason });
      continue;
    }
    state.automaticMatchFailures.delete(order);

    try {
      await assign(state.drones.get(best.drone), order, elapsed, mode, { allowHeld: false });
      await invalidateReports();
      return;
    } catch (e) {
      log.error({ err: e }, 'dispatch write failed');
    }
  }
}

// ---- 供 C 岗与农户小程序下单 ----
function addManualOrder({ from_port, to_port, weight_kg = 20, priority = 'normal', extra = null, hold, mode, confirmStatus }) {
  requireOrderPool();
  const systemId = nextOrderId() + (extra?.splitIdx ? '-' + extra.splitIdx : '');
  const [id] = orderNumbers.issueNumbers();
  extra = { ...extra, systemId };
  const effConfirm = confirmStatus || (state.autoConfirmOrders ? 'confirmed' : 'unconfirmed');
  const effHold = effConfirm === 'unconfirmed' ? true : (hold !== undefined ? hold : !state.autoConfirmOrders);
  const effMode = mode || state.defaultDispatchMode || 'auto';
  const order = {
    id,
    from_port,
    to_port,
    weight_kg,
    priority,
    status: 'pending',
    confirmStatus: effConfirm,
    hold: effHold,
    dispatchMode: effMode,
    extra,
    paymentStatus: 'unpaid',
    created_at: new Date().toISOString(),
  };
  addPoolOrders(order);
  order._insertPromise = query(
    `INSERT INTO delivery_order
     (id,priority,from_port,to_port,weight_kg,status,extra,confirm_status,dispatch_hold,dispatch_mode)
     VALUES (?,?,?,?,?,'pending',?,?,?,?)`,
    [id, priority, from_port, to_port, weight_kg, extra ? JSON.stringify(extra) : null, effConfirm, Number(effHold), effMode]
  );
  order._insertPromise.catch((e) => {
    state.orders = state.orders.filter((o) => o !== order);
    log.error({ err: e }, 'order write failed');
  });
  return order;
}

async function confirmOrder(orderId, action = 'match', droneId = null, previewMode, phase) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (!['match', 'to_b', 'auto_dispatch'].includes(action)) throw new AppError('未知订单确认方式', 400);
  if (action !== 'match' && requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能派单');
  const { summary } = checkAdmission(order);
  if (!summary.ok) {
    if (action === 'match') return { ok: true, order, complianceSummary: summary, candidates: [] };
    throw dispatchConflict(!summary.purpose.ok ? summary.purpose.reason : '合规闸门未通过，禁止派单');
  }
  const mode = action === 'to_b' ? 'confirm_b' : action === 'auto_dispatch' ? 'auto' : order.dispatchMode;
  await updatePendingControl(order, { confirmStatus: 'confirmed', hold: true, dispatchMode: mode });
  if (!order.extra?.splitGroupId && Number(order.weight_kg || 0) > getMaxApprovedPayloadKg()) {
    throw dispatchConflict(`该订单载重 ${order.weight_kg}kg 超出单机最大载重，请先在待派池点击「确认拆合多批次执行」`);
  }

  if (action === 'match') {
    return { ok: true, ...await scoreForOrder(orderId, previewMode ?? mode, phase) };
  }
  const cands = scoreCandidates(order, { mode });
  const best = droneId ? cands.find((c) => c.drone === droneId) : cands.find((c) => !c.reject);
  if (droneId && (!best || best.reject)) throw dispatchConflict(best?.reject || '指定机体当前不可派单');
  const queueGroup = action === 'to_b' && Boolean(order.extra?.splitGroupId);
  if (!best || (queueGroup && !droneId)) {
    const queued = await releaseOrderHold(orderId, mode, { confirmAll: queueGroup });
    return { ...queued, order: orderId, queued: true, sortieCount: queued.queuedCount, waitingReason: best ? null : cands[0]?.reject };
  }
  const result = await assign(state.drones.get(best.drone), order, 1, mode, { queueGroup });
  return { ok: true, ...result, ...(queueGroup ? { sortieCount: result.queuedCount + 1 } : {}) };
}

async function createSplitOrder({ from_port = 'P04', to_port = 'P06', totalKg = 80 }) {
  if (state.weatherMeltdown.active) throw new AppError('当前处于气象熔断状态，请先解除熔断', 409);
  const maxSingle = 30;
  const sorties = Math.max(2, Math.ceil(totalKg / maxSingle));
  const totalHundredths = Math.round(totalKg * 100);
  const each = Math.floor(totalHundredths / sorties);
  const weights = Array.from({ length: sorties }, (_, i) => (each + Number(i < totalHundredths % sorties)) / 100);
  const groupQuote = orderQuote({ from_port, to_port, weight_kg: totalKg, priority: 'urgent', extra: { serviceType: 'lift' } }, state.ports);
  const amounts = allocateSortieRevenue(groupQuote, weights);
  if (!amounts) throw dispatchConflict('整单报价无法分摊');
  const groupId = 'SP' + randomUUID();
  const created = [];
  const t0 = Date.now();
  for (let i = 1; i <= sorties; i++) {
    const o = addManualOrder({
      from_port,
      to_port,
      weight_kg: weights[i - 1],
      priority: 'urgent',
      extra: { source: 'd_live', serviceType: 'lift', splitGroupId: groupId, splitIdx: i, totalSorties: sorties, totalKg, groupQuote, groupMinSortieAmount: Math.min(...amounts), sortieAmount: amounts[i - 1], farmerName: '彭城坝直播间', plotName: state.ports.get(to_port)?.name || to_port },
      hold: true,
      mode: 'auto',
      confirmStatus: 'confirmed',
    });
    const cands = scoreCandidates(o);
    const best = cands.find((c) => !c.reject);
    if (best) {
      await assign(state.drones.get(best.drone), o, Math.max(1, Date.now() - t0), 'auto');
    } else {
      await updatePendingControl(o, { hold: false });
    }
    created.push(o);
  }
  pushAlert('info', 'SPLIT_DISPATCH', `批量单 ${totalKg}kg 自动拆单合运`, `${from_port} → ${to_port} 已拆为 ${sorties} 个协同架次执行`);
  return { ok: true, groupId, sorties, totalKg, orders: created };
}

function markPaymentSucceeded(memberIds, releasedIds) {
  for (const order of state.orders) {
    if (!memberIds.includes(order.id) || order.status !== 'pending') continue;
    order.paymentStatus = 'succeeded';
    if (releasedIds.includes(order.id)) order.hold = false;
  }
}

async function cancelOrder(orderId, refundOrder) {
  const order = state.orders.find((o) => o.id === orderId);
  await order?._insertPromise;
  const { cancelledIds, refund } = await orderTransaction(async (tx) => {
    const members = await getOrderGroup(tx, orderId, { lock: true });
    if (!members.length) throw Object.assign(new Error('订单不存在'), { statusCode: 404 });
    const progress = summarizeFulfillment(members, weatherHeldIds());
    const ids = members.map((member) => member.id);
    if (progress.weatherHeld) throw dispatchConflict('订单已派出，正在处理气象工单，无法直接取消');
    if (progress.allCancelled) {
      return { cancelledIds: ids, refund: await refundOrder(tx, members, true) };
    }
    if (!progress.canCancel) {
      throw dispatchConflict(progress.sortieCount > 1 ? '合运已有架次派单、送达或取消，无法直接取消整单' : '订单已派单或结束，无法直接取消');
    }
    const updated = await tx(
      `UPDATE delivery_order SET status='cancelled', dispatch_hold=1
       WHERE id IN (${ids.map(() => '?').join(',')}) AND status='pending'`, ids
    );
    if (updated.affectedRows !== ids.length) throw dispatchConflict('架次状态已变化，整单取消未执行');
    return { cancelledIds: ids, refund: await refundOrder(tx, members, false) };
  });
  for (const member of state.orders) {
    if (cancelledIds.includes(member.id)) Object.assign(member, { status: 'cancelled', hold: true });
  }
  return { ok: true, orderId, cancelledCount: cancelledIds.length, ...refund };
}

// Admission is independent of cost, payload and roster scoring. The same aircraft
// must satisfy both airspace and credential requirements.
function checkAdmission(order) {
  const purpose = evaluateCargoPurpose(order);
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  const route = from && to && planSafePath(from, to, { allowStartInside: false });
  const eligible = new Set();
  let airspacePassCount = 0;
  let realnamePassCount = 0;
  const clear = (a, b) => a && b && ((a.lat === b.lat && a.lon === b.lon) ||
    planSafePath(a, b, { allowStartInside: false }).ok);
  for (const d of state.drones.values()) {
    const prof = state.profiles.get(d.id);
    if (!prof || !d.home) continue;
    const cert = prof.uomRegistered !== false && prof.pilotCertified !== false;
    const air = route?.ok && clear(d, from) && clear(to, d.home) &&
      !checkProfilePermission(prof, state.ports, [d.home.id, order.from_port, order.to_port],
        order.extra?.serviceType || 'lift').some(msg => msg?.includes('空域权限'));
    if (cert) realnamePassCount++;
    if (air) airspacePassCount++;
    if (purpose.ok && air && cert) eligible.add(d.id);
  }
  return {
    eligible,
    summary: {
      ok: eligible.size > 0, purpose, airspaceOk: airspacePassCount > 0, airspacePassCount,
      airspaceDetail: airspacePassCount ? '起降点与航线具备适飞条件' : '没有符合空域权限和航线要求的机体',
      realnamePassCount, compliancePassCount: eligible.size, totalFleet: state.drones.size,
    },
  };
}

async function scoreForOrder(orderId, mode, phase) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  const admission = checkAdmission(order);
  if (phase === 'compliance' || !admission.summary.ok) {
    return { order, candidates: [], complianceSummary: admission.summary };
  }
  const [modelCosts, droneYearSorties] = await Promise.all([
    loadModelCostMap(query),
    loadYearSortiesByDrone(query),
  ]);
  assertPendingOrder(order);
  state.modelCosts = modelCosts;
  state.droneYearSorties = droneYearSorties;
  const { eligible, summary } = checkAdmission(order);
  const candidates = summary.ok ? scoreCandidates(order, { modelCosts, droneYearSorties, mode,
    eligible: phase === 'match' ? eligible : null }) : [];
  if (order.extra?.replacementFor) {
    const from = state.ports.get(order.from_port);
    const delivery = planSafePath(from, state.ports.get(order.to_port), { allowStartInside: false });
    for (const candidate of candidates) {
      if (candidate.reject && !candidate.businessOverrideEligible) continue;
      const drone = state.drones.get(candidate.drone);
      const approach = planSafePath(drone, from, { allowStartInside: false });
      candidate.previewPath = [...(approach.path || [drone, from]), ...(delivery.path || [])]
        .map(({ lon, lat }) => ({ lon, lat }));
    }
  }
  return { order, candidates, complianceSummary: summary };
}

async function dispatchManual(orderId, droneId, mode = 'auto', { businessOverride = false } = {}) {
  if (businessOverride && !droneId) throw new AppError('经营特批需要指定机体', 400);
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw dispatchConflict('请先人工确认订单');
  if (requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能派单');
  if (businessOverride) {
    return assign(state.drones.get(droneId), order, Math.max(1, state.stats.lastElapsedMs), mode, { businessOverride });
  }
  const [modelCosts, droneYearSorties] = await Promise.all([
    loadModelCostMap(query),
    loadYearSortiesByDrone(query),
  ]);
  state.modelCosts = modelCosts;
  state.droneYearSorties = droneYearSorties;
  const cands = scoreCandidates(order, { modelCosts, droneYearSorties, mode });
  const best = droneId ? cands.find((c) => c.drone === droneId) : cands.find((c) => !c.reject);
  if (!best) throw dispatchConflict('没有通过五约束的可用运力');
  if (best.reject) throw dispatchConflict(`${best.drone} 不可派：${best.reject}`);
  const d = state.drones.get(best.drone);
  return assign(d, order, Math.max(1, state.stats.lastElapsedMs), mode, { queueGroup: mode === 'confirm_b' });
}

// ---- 改派：把弃单重新派给可用运力 ----
async function redispatch(orderId) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw dispatchConflict('请先人工确认订单');
  const lockedDrone = [...state.drones.values()].find((d) => d.orderId === orderId && (d.manual || d.phase === 'manual'));
  if (lockedDrone) {
    throw new AppError(`互斥锁保护：${lockedDrone.id} 正由 D岗驾驶中·锁定，平台不可强行改派`, 409);
  }
  const cands = scoreCandidates(order);
  const best = cands.find((c) => !c.reject);
  if (!best) throw dispatchConflict('当前无通过五约束的运力，稍后再试');
  const result = await assign(state.drones.get(best.drone), order, 1, order.dispatchMode);
  order.aborted = false;
  order.reason = null;
  return result;
}

// ---------------- 订单生成 ----------------
async function maybeNewOrder() {
  if (!state.orderPoolOpen) return;
  const now = Date.now();
  const pendingCount = state.orders.filter((o) => o.status === 'pending').length;
  const due = now - state.lastOrderGen >= NEW_ORDER_MS;
  if (!due && pendingCount >= 8) return; // 池子低于 8 单就立刻补
  state.lastOrderGen = now;

  const ports = [...state.ports.values()].filter((p) => p.role !== 'standby');
  if (ports.length < 2) return;

  const a = pick(ports);
  let b = pick(ports);
  let guard = 0;
  while (b.id === a.id && guard++ < 10) b = pick(ports);

  const weight = Number(rnd(5, 45).toFixed(1));
  const order = addManualOrder({ from_port: a.id, to_port: b.id, weight_kg: weight });

  try {
    await order._insertPromise;
    await invalidateReports();
    state.events.unshift({ ts: new Date(), kind: 'dispatch', severity: 0, drone_id: null, payload: { new_order: order.id, from: a.id, to: b.id } });
  } catch (e) {
    log.error({ err: e }, 'automatic order write failed');
  }
}

module.exports = {
  checkAdmission,
  readDispatchCostModel,
  flagConfirmationTimeout,
  flagDeliveryTimeout,
  requiresPayment,
  operatingBlockers,
  scoreCandidates,
  getDispatchOrder,
  assertPendingOrder,
  updatePendingControl,
  pendingSortieIds,
  writeQueuedSorties,
  markQueuedSorties,
  releaseOrderHold,
  assign,
  preflightChecks,
  confirmByB,
  switchToAuto,
  getMaxApprovedPayloadKg,
  optimizeSplitPlan,
  previewSplitOrder,
  autoSplitIfOverweight,
  confirmSplitOrder,
  tryDispatch,
  addManualOrder,
  confirmOrder,
  createSplitOrder,
  markPaymentSucceeded,
  cancelOrder,
  scoreForOrder,
  dispatchManual,
  redispatch,
  maybeNewOrder,
};
