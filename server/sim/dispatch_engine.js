const { randomUUID } = require('node:crypto');
const { query, transaction, orderTransaction } = require('../db');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');
const { invalidateReports } = require('../lib/report_cache');
const { calcCostModel } = require('../analytics');
const { loadModelCostMap, loadYearSortiesByDrone, resolveModelCostParam, calcDroneDynamicCost } = require('../model_costs');
const { getOrderGroup, parseOrderExtra, summarizeFulfillment, deliveryDueAt } = require('../order_fulfillment');
const { checkBooking, checkRoster, checkProfilePermission } = require('../dispatch_policy');
const { orderQuote, allocateSortieRevenue } = require('../order_pricing');
const { MARGIN_FAILED, GROUP_MARGIN_FAILED } = require('../../shared/dispatch_stages.mjs');
const { defaultUnitCostForModel } = require('../../src/droneProfileFields.mjs');
const {
  state,
  CRUISE_MPS,
  BATTERY_PER_M,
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

function flagConfirmationTimeout(order, now) {
  if (order.status !== 'awaiting_b' || !order.confirmDeadlineAt || now <= order.confirmDeadlineAt || order.confirmTimeoutAlerted) return;
  order.confirmTimeoutAlerted = true;
  pushAlert(
    'critical', 'CONFIRM_TIMEOUT', `订单 ${order.id} B岗接单确认超时 (>15s)`,
    `指派机体 ${order.assignedDrone} 超出地面确认时限`, order.assignedDrone, order.id
  );
}

function flagDeliveryTimeout(order, now) {
  if (order.etaTargetAt == null || now <= order.etaTargetAt || order.etaAlerted) return;
  order.etaAlerted = true;
  pushAlert(
    'warn', 'DELIVERY_TIMEOUT', `订单 ${order.id} 送达超时`,
    `执飞 ${order.assignedDrone} 超出送达时限`, order.assignedDrone, order.id
  );
}

// ---------------- 五约束派单打分（含老年机降权 & B岗硬互斥锁） ----------------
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
  reservedDroneId = null,
  mode = order.dispatchMode,
} = {}) {
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  if (!from || !to) return [];

  const deliveryPlan = planSafePath(from, to, { allowStartInside: false });
  const legDist = deliveryPlan.ok ? deliveryPlan.distM : haversine(from.lat, from.lon, to.lat, to.lon);
  const weightKg = Number(order.weight_kg || 20);
  const split = Boolean(order.extra?.splitGroupId);
  const estRevenue = split ? order.extra.sortieAmount ?? null : orderQuote(order, state.ports);
  const minGroupRevenue = split ? order.extra.groupMinSortieAmount ?? null : estRevenue;
  const hasQuote = Number.isFinite(estRevenue) && Number.isFinite(minGroupRevenue);
  const now = Date.now();
  const cands = [];

  for (const d of state.drones.values()) {
    const prof = state.profiles.get(d.id) || {
      model: d.model || 'DJI T100S',
      maxPayloadKg: 50,
      reviewStatus: '',
      radiusKm: 3.5,
      batteryCycles: 80,
      unitCost: defaultUnitCostForModel(d.model, 50),
    };
    const modelParam = resolveModelCostParam(prof.model || d.model, modelCosts);
    const yearSorties = Math.max(0, Number(droneYearSorties?.get?.(d.id) || 0));
    const dynCost = calcDroneDynamicCost(modelParam, yearSorties);
    const unitCost = dynCost.nextSortieCost;
    const hasCost = Number.isFinite(unitCost) && unitCost >= 0;
    const estMargin = hasQuote && hasCost ? Number((estRevenue - unitCost).toFixed(2)) : null;
    const g5Ok = estMargin != null && estMargin >= 0 && minGroupRevenue >= unitCost;
    const approachPlan = (Math.abs(d.lat - from.lat) < 1e-6 && Math.abs(d.lon - from.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false }
      : planSafePath({ lat: d.lat, lon: d.lon }, from, { allowStartInside: false });
    const returnPlan = (Math.abs(to.lat - d.home.lat) < 1e-6 && Math.abs(to.lon - d.home.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false }
      : planSafePath(to, d.home, { allowStartInside: false });
    const distFrom = approachPlan.ok ? approachPlan.distM : haversine(d.lat, d.lon, from.lat, from.lon);
    const homeToFrom = haversine(d.home.lat, d.home.lon, from.lat, from.lon);
    const distTo = haversine(d.home.lat, d.home.lon, to.lat, to.lon);
    const returnDist = returnPlan.ok ? returnPlan.distM : distTo;
    const maxEndpointDist = Math.max(homeToFrom, distTo);
    const maxRadiusM = (prof.radiusKm || 3.5) * 1000;
    const totalDistance = distFrom + legDist + returnDist;
    const need = totalDistance * BATTERY_PER_M * 1.3;
    const durationMs = Math.ceil((totalDistance / CRUISE_MPS + 60) * 1000) + (mode === 'confirm_b' ? B_CONFIRM_MS : 0);

    const cycles = Number(prof.batteryCycles || 0);
    const isAged = cycles > 180; // 超过 300 次寿命 60% 标记为老年机
    const isLongOrHeavy = legDist > 1100 || weightKg > prof.maxPayloadKg * 0.65;
    const agedPenalty = isAged ? (isLongOrHeavy ? 0.30 : 0.04) : 0;

    // 1. 作业半径
    const g1Ok = maxEndpointDist <= maxRadiusM;
    // 2. 机型载荷
    const g2Ok = weightKg <= prof.maxPayloadKg;
    // 3. 电池电量
    const minNeed = Math.max(25, need + 8);
    const g3Ok = d.battery >= minNeed;
    // 4. 档期冲突 & 空域/B岗锁/准入/故障
    const blockers = operatingBlockers(order, d, prof, durationMs, now);
    if (state.weatherMeltdown.active) blockers.push('气象熔断停飞');
    if (prof.reviewStatus !== 'approved' || state.reviewingDrones.has(d.id)) blockers.push('A岗未准入或正在审核');
    else if (mode === 'confirm_b' && Number(prof.healthScore ?? 0) < B_MIN_HEALTH) blockers.push('机体健康未达到 B 岗安检要求');
    const blockedZone = deliveryPlan.blocked ? deliveryPlan.zone
      : approachPlan.blocked ? approachPlan.zone
      : returnPlan.blocked ? returnPlan.zone
      : null;
    if (blockedZone) blockers.push(`起降点位于禁飞区(${blockedZone.name})`);
    else if (!deliveryPlan.ok || !approachPlan.ok || !returnPlan.ok) blockers.push('禁飞区完全阻断，无可行绕飞航线');
    if (d.manual || d.phase === 'manual') blockers.push('B岗驾驶中·锁定');
    else if (d.maintenanceFrozen) blockers.push('检修冻结·待维护恢复');
    else if (d.faultFrozen) blockers.push('故障处置冻结');
    else if (d.phase === 'fault' || d._faulting) blockers.push('机体故障停运');
    else if (d.phase === 'landed') blockers.push('已迫降待回巢');
    else if (d.phase !== 'idle' || (d._assigning && d.id !== reservedDroneId)) blockers.push('档期占用/忙');
    const g4Ok = blockers.length === 0;
    const detoured = deliveryPlan.detoured || approachPlan.detoured || returnPlan.detoured;
    const scheduleReason = g4Ok
      ? (detoured ? '预约、排班、空域和服务类型符合（已自动规划绕飞禁飞区）' : '预约、排班、空域和服务类型均符合')
      : blockers.join('；');

    let reject = null;
    if (!g4Ok) reject = blockers[0];
    else if (!g1Ok) reject = `超半径>${prof.radiusKm}km`;
    else if (!g2Ok) reject = `超载荷>${prof.maxPayloadKg}kg`;
    else if (!g3Ok) reject = '剩余电量不足';
    else if (!hasCost) reject = 'A岗档案参考成本未就绪';
    else if (!hasQuote) reject = '缺少整单报价或架次分摊';
    else if (!g5Ok) reject = estMargin < 0 ? MARGIN_FAILED : GROUP_MARGIN_FAILED;

    const rawScore =
      0.50 * (1 - Math.min(1, distFrom / maxRadiusM)) +
      0.30 * (d.battery / 100) +
      0.20 * (1 - Math.min(1, need / 60));
    const operationalScore = Math.max(0.01, rawScore - agedPenalty);
    const score = reject ? 0 : operationalScore;
    const businessOverrideEligible = order.confirmStatus === 'confirmed' && g1Ok && g2Ok && g3Ok && g4Ok &&
      hasCost && hasQuote && !g5Ok;

    cands.push({
      drone: d.id,
      model: prof.model,
      max_kg: prof.maxPayloadKg,
      radius_km: prof.radiusKm,
      unit_cost: unitCost,
      year_sorties: yearSorties,
      annual_total_cost: dynCost.annualTotalCost,
      per_trip_battery: dynCost.perTripBattery,
      group_quote: split ? order.extra.groupQuote ?? null : estRevenue,
      est_revenue: estRevenue,
      est_margin: estMargin,
      dist_m: Math.round(distFrom),
      leg_m: Math.round(legDist),
      battery: Math.round(d.battery),
      battery_cycles: cycles,
      is_aged: isAged,
      aged_penalty: agedPenalty,
      need_pct: Math.round(need),
      score: Number(score.toFixed(3)),
      _opScore: operationalScore,
      reject,
      businessOverrideEligible,
      gates: {
        radius: { ok: g1Ok, label: '作业半径', detail: `${(maxEndpointDist / 1000).toFixed(2)}/${prof.radiusKm}km` },
        payload: { ok: g2Ok, label: '机型载荷', detail: `${weightKg}/${prof.maxPayloadKg}kg` },
        battery: { ok: g3Ok, label: '电池电量', detail: `${Math.round(d.battery)}% (需${Math.round(minNeed)}%)` },
        schedule: { ok: g4Ok, label: '档期冲突', detail: scheduleReason },
        cost: { ok: g5Ok, label: '综合成本', detail: hasCost && hasQuote
          ? `${split ? '架次分摊' : '订单报价'} ¥${estRevenue.toFixed(2)} · 动态单次成本 ¥${unitCost.toFixed(2)} (${modelParam.model} · 本年${yearSorties}+1架次) · 毛利 ¥${estMargin.toFixed(2)}${estMargin >= 0 && !g5Ok ? ' · 同组存在亏损架次' : ''}`
          : hasCost ? '缺少整单报价或架次分摊' : '机型成本模型未就绪' },
      },
    });
  }
  cands.sort((a, b) => {
    const rank = (c) => (!c.reject ? 2 : c.businessOverrideEligible ? 1 : 0);
    const dr = rank(b) - rank(a);
    if (dr !== 0) return dr;
    if (!a.reject) return b.score - a.score;
    if (a.businessOverrideEligible) return (b._opScore || 0) - (a._opScore || 0);
    return (b._opScore || 0) - (a._opScore || 0);
  });
  for (const c of cands) delete c._opScore;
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

async function assign(d, order, elapsed, mode = 'auto', { queueGroup = false, allowHeld = true, businessOverride = false } = {}) {
  if (state.weatherMeltdown.active) throw dispatchConflict('当前处于气象熔断状态，禁止派单');
  if (!d) throw new AppError('指定机体不存在', 404);
  if (d.manual || d.phase === 'manual') {
    throw new AppError(`互斥锁保护：${d.id} 正由 B岗人工驾驶中，平台不可抢控`, 409);
  }
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw new AppError('订单尚未确认', 409);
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
  order._assigning = true;
  d._assigning = finished.promise;
  try {
    await order._insertPromise;
    await orderTransaction(async (tx) => {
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
      const scoredOrder = businessOverride ? { ...order, extra: stored.extra } : order;
      const candidates = scoreCandidates(scoredOrder, { modelCosts, droneYearSorties, reservedDroneId: d.id, mode });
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
        `UPDATE delivery_order SET status='assigned', dispatch_hold=0, dispatch_mode=?
         WHERE id=? AND status='pending' AND confirm_status='confirmed'`,
        [mode, order.id]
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
      const latest = scoreCandidates(scoredOrder, { modelCosts, droneYearSorties, reservedDroneId: d.id, mode }).find((item) => item.drone === d.id);
      checkDispatchCandidate(latest, businessOverride);
      if (order.status !== 'pending') throw dispatchConflict('派单期间订单状态变化，请重新校核');
    });
  } finally {
    delete order._assigning;
    delete d._assigning;
    finished.resolve();
  }

  order.hold = false;
  state.automaticMatchFailures.delete(order);
  order.confirmStatus = 'confirmed';
  order.dispatchMode = mode;
  order.assignedDrone = d.id;
  order.etaTargetAt = deliveryDueAt(order, plannedArrival);
  order.etaAlerted = false;
  order.bConfirmed = false;
  order.bConfirmedAt = null;
  markQueuedSorties(queuedIds, mode);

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
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  const home = drone?.home;
  const hasRoute = Boolean(from && to && home);
  let routeDistM = 0;
  let needPct = 0;
  let durationMs = 0;
  let nfzRouteOk = false;
  let detoured = false;
  let blockedZone = null;
  if (hasRoute) {
    const pickupPlan = (Math.abs(drone.lat - from.lat) < 1e-6 && Math.abs(drone.lon - from.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false }
      : planSafePath({ lat: drone.lat, lon: drone.lon }, from, { allowStartInside: false });
    const deliveryPlan = planSafePath(from, to, { allowStartInside: false });
    const backPlan = (Math.abs(to.lat - home.lat) < 1e-6 && Math.abs(to.lon - home.lon) < 1e-6)
      ? { ok: true, blocked: false, zone: null, distM: 0, detoured: false }
      : planSafePath(to, home, { allowStartInside: false });
    routeDistM = pickupPlan.distM + deliveryPlan.distM;
    needPct = (routeDistM + backPlan.distM) * BATTERY_PER_M * 1.3;
    durationMs = Math.ceil(((routeDistM + backPlan.distM) / CRUISE_MPS + 60) * 1000);
    nfzRouteOk = pickupPlan.ok && deliveryPlan.ok && backPlan.ok;
    detoured = pickupPlan.detoured || deliveryPlan.detoured || backPlan.detoured;
    blockedZone = pickupPlan.zone || deliveryPlan.zone || backPlan.zone;
  }
  const battery = Number(drone?.battery);
  const healthScore = Number(profile?.healthScore ?? 0);
  const windMps = state.weatherMeltdown.active ? 17.5 : 2.4;
  const batteryOk = hasRoute && battery >= Math.max(25, needPct + 8);
  const healthOk = profile?.reviewStatus === 'approved' && healthScore >= B_MIN_HEALTH
    && drone?.phase !== 'fault' && !drone?._faulting && !state.reviewingDrones.has(drone?.id);
  const windOk = windMps <= 10.7;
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
  const operation = hasRoute ? operatingBlockers(order, drone, profile, durationMs, Date.now()) : [];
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
      throw dispatchConflict('订单当前不处于待 B 岗安检状态');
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

async function autoSplitIfOverweight(order) {
  if (order.extra?.splitGroupId || order._splitting) return;
  const maxCap = getMaxApprovedPayloadKg();
  const totalKg = Number(order.weight_kg || 0);
  if (totalKg <= maxCap) return;

  const eachMax = Math.min(45, maxCap);
  const sorties = Math.max(2, Math.ceil(totalKg / eachMax));
  const totalHundredths = Math.round(totalKg * 100);
  const perSortie = Math.floor(totalHundredths / sorties);
  const remainder = totalHundredths % sorties;
  const weights = Array.from({ length: sorties }, (_, i) => (perSortie + Number(i < remainder)) / 100);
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
        ...baseExtra, splitGroupId: groupId, totalSorties: sorties, originalKg: totalKg,
        bookingReference: baseExtra.bookingReference ?? order.created_at,
        groupQuote, groupMinSortieAmount: Math.min(...amounts),
      };
      const primaryExtra = { ...splitExtra, splitIdx: 1, sortieAmount: amounts[0] };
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
          confirmStatus: order.confirmStatus,
          hold: order.hold,
          dispatchMode: order.dispatchMode,
          extra: { ...splitExtra, splitIdx: i + 1, sortieAmount: amounts[i] },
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
    `超重单 ${order.id} (${totalKg}kg) 自动拆单`,
    `${order.from_port} → ${order.to_port} 已拆为 ${sorties} 架次 (${weights.join('/')}kg) 协同运送`,
    null,
    order.id
  );
  await invalidateReports();
}

async function confirmSplitOrder(orderId) {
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
  await autoSplitIfOverweight(order);
  state.automaticMatchFailures.delete(order);
  if (order.confirmStatus !== 'confirmed') {
    await updatePendingControl(order, { confirmStatus: 'confirmed', hold: false });
  } else if (order.hold) {
    await updatePendingControl(order, { hold: false });
  }
  const groupId = order.extra?.splitGroupId;
  if (groupId) {
    for (const o of state.orders) {
      if (o.extra?.splitGroupId === groupId && o.status === 'pending') {
        o.confirmStatus = 'confirmed';
        o.hold = false;
        query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=0 WHERE id=? AND status='pending'", [o.id]).catch(() => {});
      }
    }
  }
  return {
    ok: true,
    orderId,
    splitGroupId: groupId || null,
    sorties: order.extra?.totalSorties || 2,
    originalKg: totalKg,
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
      d.phase === 'awaiting_takeoff' ||
      d.phase === 'awaiting_return'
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
    const cands = scoreCandidates(order, { mode });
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
  const id = 'O' + String(Date.now()).slice(-7) + (extra?.splitIdx ? '-' + extra.splitIdx : '');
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
  state.orders.unshift(order);
  if (state.orders.length > 60) {
    const closed = state.orders.findLastIndex((o) => ['delivered', 'cancelled', 'land_transfer'].includes(o.status));
    if (closed !== -1) state.orders.splice(closed, 1);
  }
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

async function confirmOrder(orderId, action = 'match', droneId = null, previewMode) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (!['match', 'to_b', 'auto_dispatch'].includes(action)) throw new AppError('未知订单确认方式', 400);
  if (action !== 'match' && requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能派单');
  const mode = action === 'to_b' ? 'confirm_b' : action === 'auto_dispatch' ? 'auto' : order.dispatchMode;
  await updatePendingControl(order, { confirmStatus: 'confirmed', hold: true, dispatchMode: mode });
  if (!order.extra?.splitGroupId && Number(order.weight_kg || 0) > getMaxApprovedPayloadKg()) {
    throw dispatchConflict(`该订单载重 ${order.weight_kg}kg 超出单机最大载重，请先在待派池点击「确认拆合多批次执行」`);
  }

  if (action === 'match') {
    return { ok: true, order, candidates: scoreCandidates(order, { mode: previewMode ?? mode }) };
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
    const progress = summarizeFulfillment(members);
    const ids = members.map((member) => member.id);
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

async function scoreForOrder(orderId, mode) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  const [modelCosts, droneYearSorties] = await Promise.all([
    loadModelCostMap(query),
    loadYearSortiesByDrone(query),
  ]);
  state.modelCosts = modelCosts;
  state.droneYearSorties = droneYearSorties;
  return { order, candidates: scoreCandidates(order, { modelCosts, droneYearSorties, mode }) };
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
    throw new AppError(`互斥锁保护：${lockedDrone.id} 正由 B岗驾驶中·锁定，平台不可强行改派`, 409);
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
