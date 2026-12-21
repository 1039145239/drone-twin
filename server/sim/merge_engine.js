const orderNumbers = require('../order_numbers');
const { query } = require('../db');
const { AppError } = require('../lib/errors');
const { evaluateCargoPurpose } = require('../../shared/compliance.mjs');
const { orderQuote } = require('../order_pricing');
const { checkBooking, checkRoster, checkProfilePermission } = require('../dispatch_policy');
const { sortieWorkload, loadModelCostMap, resolveModelCostParam } = require('../model_costs');
const {
  state,
  DISTANCE_SCALE,
  CRUISE_MPS,
  plannedBatteryUse,
  B_MIN_HEALTH,
  pushAlert,
  logEvent,
  dispatchConflict,
} = require('./state');
const { haversine, planSafePath } = require('./pathfinding');
const { checkAdmission, assign, getDispatchOrder, getMaxApprovedPayloadKg, scoreCandidates } = require('./dispatch_engine');

function resolveOverrideFlag(order, droneId, mode) {
  const cands = scoreCandidates({...order,confirmStatus:'confirmed'}, { mode });
  const hit = cands.find((c) => c.drone === droneId);
  return Boolean(hit && hit.reject && hit.businessOverrideEligible);
}

const DEFAULT_PROXIMITY_M = 500;
const MAX_DETOUR_RATIO = 0.20;
const SAFETY_BATTERY_MARGIN_PCT = 20;
const SERVICE_LABEL = {
  lift: '吊运',
  spray: '打药',
  spread: '撒肥',
  patrol: '植保巡田',
  downlink: '顺路包裹',
};

function ensureMergeState() {
  if (!(state.ignoredMergePairs instanceof Set)) {
    state.ignoredMergePairs = new Set();
  }
  if (!Number.isFinite(Number(state.mergeProximityM))) {
    state.mergeProximityM = DEFAULT_PROXIMITY_M;
  }
  state.mergeMinBatteryPct ??= SAFETY_BATTERY_MARGIN_PCT;
  state.mergeMaxOrders ??= 8;
  return state;
}

function portVec(a, b) {
  const latScale = 110574;
  const lonScale = 111320 * Math.cos(((Number(a.lat) + Number(b.lat)) / 2) * (Math.PI / 180));
  return {
    x: (Number(b.lon) - Number(a.lon)) * lonScale,
    y: (Number(b.lat) - Number(a.lat)) * latScale,
  };
}

function isSameDirection(aFrom, aTo, bFrom, bTo) {
  if (!aFrom || !aTo || !bFrom || !bTo) return false;
  if (aFrom.id === bFrom.id || aTo.id === bTo.id || aFrom.id === bTo.id || aTo.id === bFrom.id) {
    return true;
  }
  const v1 = portVec(aFrom, aTo);
  const v2 = portVec(bFrom, bTo);
  const m1 = Math.hypot(v1.x, v1.y);
  const m2 = Math.hypot(v2.x, v2.y);
  if (m1 < 10 || m2 < 10) return true;
  const cos = (v1.x * v2.x + v1.y * v2.y) / (m1 * m2);
  return cos >= -0.05;
}

function planSegment(a, b, allowStartInside = false) {
  if (!a || !b) return { ok: false, blocked: false, zone: null, distM: 0, detoured: false };
  const aLat = Number(a.lat);
  const aLon = Number(a.lon);
  const bLat = Number(b.lat);
  const bLon = Number(b.lon);
  if (!Number.isFinite(aLat) || !Number.isFinite(aLon) || !Number.isFinite(bLat) || !Number.isFinite(bLon)) {
    return { ok: false, blocked: false, zone: null, distM: 0, detoured: false };
  }
  if (Math.abs(aLat - bLat) < 1e-6 && Math.abs(aLon - bLon) < 1e-6) {
    return { ok: true, blocked: false, zone: null, distM: 0, detoured: false };
  }
  return planSafePath({ lat: aLat, lon: aLon }, { lat: bLat, lon: bLon }, { allowStartInside });
}

function routeLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    total += haversine(Number(a.lat), Number(a.lon), Number(b.lat), Number(b.lon));
  }
  return total;
}

function isChainedOrder(orderId) {
  for (const d of state.drones.values()) {
    if (Array.isArray(d.chainedOrders) && d.chainedOrders.some((x) => x.orderId === orderId)) {
      return true;
    }
  }
  return false;
}

function droneComplianceOk(d, prof) {
  if (!d || !prof) return false;
  if (prof.reviewStatus !== 'approved' || state.reviewingDrones.has(d.id)) return false;
  if (prof.uomRegistered === false || prof.pilotCertified === false) return false;
  if (d.manual || d.phase === 'manual' || d.faultFrozen || d.maintenanceFrozen || d.phase === 'fault' || d._faulting || d.phase === 'landed') {
    return false;
  }
  return true;
}

function estimateMarginalCostYuan(extraPhysicalDistM, modelName) {
  const param = resolveModelCostParam(modelName || 'DJI T100S', state.modelCosts);
  const perTripBattery = Number(param?.battery_price || 2000) / Math.max(1, Number(param?.battery_cycles || 300));
  const extraLogicalKm = (extraPhysicalDistM * DISTANCE_SCALE) / 1000;
  // 按增量航距折算边际耗电损耗 + 极少量增量维护摊销
  return Number(Math.max(1.5, perTripBattery * 0.28 + extraLogicalKm * 1.45).toFixed(2));
}

function checkOrderTimeWindow(order, durationMs, now) {
  const bookingErr = checkBooking(order, now, durationMs);
  if (bookingErr) return bookingErr;
  const cutoff = order.etaTargetAt || Date.parse(order.deadline || order.extra?.promise_time);
  if (cutoff && now + durationMs > cutoff) {
    return '合并送达将超出承诺时效';
  }
  return null;
}

function formatOrderBrief(o) {
  const fp = state.ports.get(o.from_port);
  const tp = state.ports.get(o.to_port);
  const svc = String(o.extra?.serviceType || 'lift');
  return {
    id: o.id,
    displayId: orderNumbers.displayId(o.id),
    fromPort: o.from_port,
    toPort: o.to_port,
    fromName: fp?.name || o.from_port,
    toName: tp?.name || o.to_port,
    weightKg: Number(o.weight_kg || 0),
    serviceType: svc,
    serviceLabel: SERVICE_LABEL[svc] || svc,
    cargoName: o.extra?.cargoName || o.extra?.material || o.extra?.crop || SERVICE_LABEL[svc] || '农用物资',
    status: o.status,
  };
}

// 仅在一次快照内复用同一段路径和同一时长的档期结果，下一帧及派发前全部重算。
function createMergeContext() {
  const now = Date.now();
  const paths = new Map();
  const slots = new Map();
  const admissions = new Map();
  return {
    eligible(order, id) {
      if (!admissions.has(order)) admissions.set(order, checkAdmission(order).eligible);
      return admissions.get(order).has(id);
    },
    now,
    segment(from, to, first) {
      const key = [from.lat, from.lon, to.lat, to.lon, first].join(',');
      if (!paths.has(key)) paths.set(key, planSegment(from, to, first));
      return paths.get(key);
    },
    roster(profile, duration) {
      let byDuration = slots.get(profile);
      if (!byDuration) {
        byDuration = new Map();
        slots.set(profile, byDuration);
      }
      if (!byDuration.has(duration)) {
        byDuration.set(duration, checkRoster(profile.weeklySlots, now, duration));
      }
      return byDuration.get(duration);
    },
  };
}

function evaluateCandidateChain(context, {
  mergeType,
  sceneTitle,
  sceneBadge,
  drone,
  prof,
  primaryOrder,
  secondaryOrder,
  waypointPorts,
  basePhysicalDistM,
  incrementalPhysicalDistM,
  sameDir,
  minAnchorLogicalM,
  proximityM,
  combinedWeightKg,
  corridorPass,
  corridorNote,
  additional = [],
}) {
  const { now } = context;
  let totalPhysicalM = 0;
  let loadedPhysicalM = 0;
  let allPathOk = !state.weatherMeltdown.active;
  let pathDetoured = false;
  let pathBlocker = state.weatherMeltdown.active ? '气象熔断停飞' : null;

  for (let i = 0; i < waypointPorts.length - 1; i++) {
    const seg = context.segment(waypointPorts[i], waypointPorts[i + 1], i === 0);
    const segmentM = seg.ok
      ? seg.distM
      : haversine(Number(waypointPorts[i].lat), Number(waypointPorts[i].lon), Number(waypointPorts[i + 1].lat), Number(waypointPorts[i + 1].lon));
    totalPhysicalM += segmentM;
    // 与单派同口径：首个取货点到末个卸货点核算一次，空驶与返航仍计入安全检查。
    if (i > 0 && i < waypointPorts.length - 2) loadedPhysicalM += segmentM;
    if (!seg.ok) {
      allPathOk = false;
      pathBlocker = seg.blocked && seg.zone ? `禁飞区阻断(${seg.zone.name})` : '禁飞区无可行绕飞航线';
    }
    if (seg.detoured) pathDetoured = true;
  }

  const totalLogicalKm = Number(((totalPhysicalM * DISTANCE_SCALE) / 1000).toFixed(2));
  const incrementalLogicalM = Math.max(0, Math.round(incrementalPhysicalDistM * DISTANCE_SCALE));
  const incrementalLogicalKm = Number((incrementalLogicalM / 1000).toFixed(2));
  const detourRatio = basePhysicalDistM > 1 ? Math.max(0, incrementalPhysicalDistM / basePhysicalDistM) : 0;
  const detourPct = Math.round(detourRatio * 100);

  // 1) 电量校验：合并总航程耗电 + 20% 安全余量
  const needPct = Math.ceil(plannedBatteryUse(totalPhysicalM));
  const currentBat = Number(drone.battery || 0);
  const batteryReservePct = Number((currentBat - needPct).toFixed(1));
  const reserve = Math.max(8, state.mergeMinBatteryPct);
  const batteryOk = currentBat >= 25 && currentBat - needPct >= reserve;

  // 2) 作业半径校验（按机直线作业半径圈）
  const maxRadiusM = Number(prof.radiusKm || 12) * 1000;
  let maxEndpointLogicalM = 0;
  for (const pt of waypointPorts) {
    if (!pt || !drone.home) continue;
    const dM = haversine(Number(drone.home.lat), Number(drone.home.lon), Number(pt.lat), Number(pt.lon)) * DISTANCE_SCALE;
    if (dM > maxEndpointLogicalM) maxEndpointLogicalM = dM;
  }
  const requiredRadiusKm = Math.max(...[primaryOrder, secondaryOrder, ...additional]
    .map(order => Number(order?.extra?.operationRadiusKm || 0)));
  const radiusOk = Math.max(maxEndpointLogicalM, requiredRadiusKm * 1000) <= maxRadiusM;

  // 3) 载荷 & 时效 & 空域服务权限校验
  const maxPayloadKg = Number(prof.maxPayloadKg || 50);
  const payloadOk = combinedWeightKg <= maxPayloadKg;
  const loadFactorPct = Math.round((combinedWeightKg / Math.max(1, maxPayloadKg)) * 100);
  const estDurationMs = Math.ceil((totalPhysicalM / CRUISE_MPS + 90) * 1000);
  const rosterErr = context.roster(prof, estDurationMs) ||
    [primaryOrder,secondaryOrder,...additional].filter(Boolean).map(o=>checkBooking(o,now,estDurationMs)).find(Boolean);
  const primaryTimeErr = primaryOrder ? checkOrderTimeWindow(primaryOrder, estDurationMs, now) : null;
  const secondaryTimeErr = [secondaryOrder,...additional].map(o=>checkOrderTimeWindow(o,estDurationMs,now)).find(Boolean);
  const portIds = [
    drone.home?.id,
    primaryOrder?.from_port,
    primaryOrder?.to_port,
    secondaryOrder.from_port,
    secondaryOrder.to_port,
    ...additional.map(o=>o.to_port),
  ].filter(Boolean);
  const permErrs = [
    ...(primaryOrder ? checkProfilePermission(prof, state.ports, portIds, primaryOrder.extra?.serviceType || 'lift') : []),
    ...[secondaryOrder,...additional].flatMap(o=>checkProfilePermission(prof,state.ports,portIds,o.extra?.serviceType||'lift')),
  ];
  const etaOk = !primaryTimeErr && !secondaryTimeErr && !permErrs.length;
  const etaReason = primaryTimeErr || secondaryTimeErr || permErrs[0] || `预计 ${Math.max(2, Math.round(estDurationMs / 60000))} 分钟送达`;

  // 4) 整架次按合计收入和总载荷核算，空返捎带单独看增量毛利。
  const primaryRevenue = primaryOrder ? Number(orderQuote(primaryOrder, state.ports) || 0) : 0;
  const secondaryRevenue = Number([secondaryOrder, ...additional]
    .reduce((sum, order) => sum + Number(orderQuote(order, state.ports) || 0), 0).toFixed(2));
  const combinedRevenue = Number((primaryRevenue + secondaryRevenue).toFixed(2));
  const model = prof.model || drone.model;
  const workloadKm = Number((loadedPhysicalM * DISTANCE_SCALE / 1000).toFixed(2));
  const combinedCost = sortieWorkload(combinedWeightKg, workloadKm, model).breakdown.floatingTotal;
  const combinedNetIncome = Number((combinedRevenue - combinedCost).toFixed(2));
  const rescuesSubThreshold = Boolean(primaryOrder && combinedNetIncome >= 0 &&
    [primaryOrder, secondaryOrder, ...additional].some(order => {
      const from = state.ports.get(order.from_port);
      const to = state.ports.get(order.to_port);
      if (!from || !to) return false;
      const leg = context.segment(from, to, false);
      if (!leg.ok) return false;
      const km = Number((leg.distM * DISTANCE_SCALE / 1000).toFixed(2));
      return orderQuote(order, state.ports) < sortieWorkload(order.weight_kg, km, model).breakdown.floatingTotal;
    }));
  const incrementalCost = estimateMarginalCostYuan(incrementalPhysicalDistM, prof.model || drone.model);
  const deltaMargin = Number((secondaryRevenue - incrementalCost).toFixed(2));
  const costOk = mergeType === 'return_backhaul' ? deltaMargin >= 0 : combinedNetIncome >= 0;

  // 路径总评
  const pathOk = allPathOk && !permErrs.some((e) => e.includes('空域'));

  const pathDetail = !pathOk ? (pathBlocker || '航线受阻') : !sameDir ? '方向逆行绕远'
    : !corridorPass ? corridorNote : pathDetoured ? '禁飞区绕飞可行' : '适飞走廊净空';
  const checks = {
    radius: {
      ok: radiusOk, label: '作业半径',
      detail: `最远 ${Math.max(maxEndpointLogicalM / 1000, requiredRadiusKm).toFixed(2)} / ${maxRadiusM / 1000} km`,
    },
    payload: {
      ok: payloadOk, label: '机型载荷',
      detail: `${payloadOk ? '' : '叠加超载 '}${combinedWeightKg} / ${maxPayloadKg} kg · ${loadFactorPct}%`,
    },
    battery: {
      ok: batteryOk, label: '电量续航',
      detail: `总程 ${totalLogicalKm} km · 余量 ${batteryReservePct}%（安全线 ${reserve}%）`,
    },
    schedule: {
      ok: pathOk && corridorPass && sameDir && etaOk && !rosterErr, label: '航线与档期',
      detail: [pathDetail, etaReason, rosterErr || '可用档期内'].join(' · '),
    },
    cost: {
      ok: costOk, label: mergeType === 'return_backhaul' ? '增量成本' : '综合成本',
      detail: mergeType === 'return_backhaul' ? `增量毛利 ¥${deltaMargin.toFixed(2)}`
        : `整组收入 ¥${combinedRevenue.toFixed(2)} − 变动成本 ¥${combinedCost.toFixed(2)} · 毛利 ¥${combinedNetIncome.toFixed(2)}`,
    },
  };
  const rejectReasons = Object.values(checks).filter(check => !check.ok).map(check => check.label + '：' + check.detail);
  const members = [primaryOrder, secondaryOrder, ...additional].filter(Boolean);
  const rejected = members.filter(o => !context.eligible(o, drone.id));
  const admission = {
    ok: !rejected.length, label: '合规闸门',
    detail: rejected.length ? rejected.map(o => o.id).join('、') + ' 未通过用途、空域或机体资质核验'
      : members.length + ' 单用途合规 · 空域适飞 · UOM 实名及持证通过',
  };
  if (!admission.ok) rejectReasons.unshift(admission.detail);
  const canMerge = !rejectReasons.length;
  const pairKey = `${mergeType}:${primaryOrder ? primaryOrder.id : drone.id}:${secondaryOrder.id}:${drone.id}` + additional.map(o=>'+'+o.id).join('');
  return {
    pairKey,
    additionalOrders: additional.map(formatOrderBrief),
    mergeType,
    sceneTitle,
    sceneBadge,
    droneId: drone.id,
    droneModel: prof.model || drone.model || 'DJI T100S',
    droneStatus: drone.phase,
    primaryOrder: primaryOrder ? formatOrderBrief(primaryOrder) : null,
    secondaryOrder: formatOrderBrief(secondaryOrder),
    corridor: {
      detourPct,
      incrementalDistM: incrementalLogicalM,
      incrementalKm: incrementalLogicalKm,
      totalKm: totalLogicalKm,
      workloadKm,
      minAnchorDistM: Math.round(minAnchorLogicalM),
      proximityThresholdM: proximityM,
      sameDirection: sameDir,
      note: corridorNote,
    },
    metrics: {
      deltaMargin,
      secondaryRevenue,
      combinedRevenue,
      combinedCost,
      combinedNetIncome,
      rescuesSubThreshold,
      incrementalCost,
      batteryReservePct,
      currentBatteryPct: Number(currentBat.toFixed(1)),
      needBatteryPct: needPct,
      combinedWeightKg,
      maxPayloadKg,
      loadFactorPct,
    },
    admission,
    checks,
    canMerge,
    rejectReason: rejectReasons.join('；') || null,
  };
}

function rankIdleDronesForMerge(context, requiredWeightKg, anchorPort, requiredRadiusKm = 0) {
  const ranked = [];
  for (const d of state.drones.values()) {
    if (d.phase !== 'idle' || d._assigning) continue;
    const prof = state.profiles.get(d.id);
    if (!droneComplianceOk(d, prof)) continue;
    const fits = Number(prof.maxPayloadKg || 50) >= requiredWeightKg;
    if (Number(prof.healthScore || 0) < B_MIN_HEALTH) continue;
    const dist = anchorPort ? haversine(Number(d.lat), Number(d.lon), Number(anchorPort.lat), Number(anchorPort.lon)) : 0;
    const radiusPenalty = Number(prof.radiusKm || 12) < requiredRadiusKm ? 100000 : 0;
    const score = (context.roster(prof, 90000)?-100000:0) - radiusPenalty + Number(d.battery || 0) * 2 - dist * 0.04 - (Number(prof.batteryCycles || 0) > 180 ? 35 : 0);
    ranked.push({ drone: d, prof, fits, score });
  }
  return ranked.sort((a, b) => Number(b.fits) - Number(a.fits) || b.score - a.score);
}

function computeMergeSuggestions(opts = {}) {
  const context = createMergeContext();
  ensureMergeState();
  const proximityM = Number.isFinite(Number(opts.proximityM))
    ? Math.max(100, Math.min(2000, Math.round(Number(opts.proximityM))))
    : state.mergeProximityM;

  const suggestions = [];
  const seenKeys = new Set();
  const maxCap = getMaxApprovedPayloadKg();

  const selected = opts.orderIds && new Set(opts.orderIds);
  if (selected && (selected.size !== opts.orderIds.length || selected.size > state.mergeMaxOrders))
    throw new AppError('拼单数量不符合当前规则', 409);
  if (selected) {
    for (const o of state.orders) {
      if (!selected.has(o.id)) continue;
      const purpose = evaluateCargoPurpose(o);
      if (!purpose.ok) throw new AppError(o.id + ' 合规闸门 · ' + purpose.reason, 409);
    }
  }
  const pendingValid = state.orders.filter((o) =>
    (!selected || selected.has(o.id)) &&
    o.status === 'pending' &&
    !o._assigning &&
    !o._splitting && !o._updatingControl &&
    !(o.extra?.paymentRequired && o.paymentStatus!=='succeeded') &&
    !o.extra?.splitGroupId &&
    !isChainedOrder(o.id) &&
    Number(o.weight_kg || 0) <= maxCap &&
    evaluateCargoPurpose(o).ok
  );

  // ---------------- 场景 A：作业前捎带（植保/打药/撒肥/巡田 + 顺路包裹） ----------------
  const workOrders = pendingValid.filter((o) => {
    const svc = String(o.extra?.serviceType || 'lift').toLowerCase();
    return ['spray', 'spread', 'patrol'].includes(svc) &&
      o.status==='pending' && !o._assigning &&
      evaluateCargoPurpose(o).ok;
  });
  const piggybackParcels = pendingValid.filter((o) => {
    const svc = String(o.extra?.serviceType || 'lift').toLowerCase();
    return svc === 'downlink' || Number(o.weight_kg || 0) <= 15;
  });

  for (const work of workOrders) {
    const wFrom = state.ports.get(work.from_port);
    const wTo = state.ports.get(work.to_port);
    if (!wFrom || !wTo) continue;
    const assigned = work.assignedDrone ? state.drones.get(work.assignedDrone) : null;
    if (work.assignedDrone && (!assigned || !droneComplianceOk(assigned, state.profiles.get(assigned.id)) ||
        assigned.chainedOrders?.length)) continue;

    for (const parcel of piggybackParcels) {
      if(parcel.extra?.batch!==work.extra?.batch||parcel.extra?.wave!==work.extra?.wave)continue;
      if (parcel.id === work.id) continue;
      if ((work.extra?.priorityBatch || parcel.extra?.priorityBatch) &&
          (!work.extra?.priorityBatch || !parcel.extra?.priorityBatch ||
           parcel.extra?.serviceType !== 'downlink' || parcel.to_port !== work.to_port)) continue;
      const pFrom = state.ports.get(parcel.from_port);
      const pTo = state.ports.get(parcel.to_port);
      if (!pFrom || !pTo) continue;

      const minAnchorPhysM = Math.min(
        haversine(Number(pFrom.lat), Number(pFrom.lon), Number(wFrom.lat), Number(wFrom.lon)),
        haversine(Number(pTo.lat), Number(pTo.lon), Number(wTo.lat), Number(wTo.lon)),
        haversine(Number(pTo.lat), Number(pTo.lon), Number(wFrom.lat), Number(wFrom.lon)),
        haversine(Number(pFrom.lat), Number(pFrom.lon), Number(wTo.lat), Number(wTo.lon))
      );
      const minAnchorLogicalM = minAnchorPhysM * DISTANCE_SCALE;
      const sameDir = isSameDirection(wFrom, wTo, pFrom, pTo);

      const combinedWeightKg = Number(work.weight_kg || 0) + Number(parcel.weight_kg || 0);
      const candidates = assigned
        ? [{ drone: assigned, prof: state.profiles.get(assigned.id) }]
        : rankIdleDronesForMerge(context, combinedWeightKg, wFrom, work.extra?.operationRadiusKm);
      let best = null;
      for (const { drone, prof } of candidates) {
        const startPt = { lat: Number(drone.lat), lon: Number(drone.lon), id: drone.home?.id };
        const basePhys =
          haversine(startPt.lat, startPt.lon, Number(wFrom.lat), Number(wFrom.lon)) +
          haversine(Number(wFrom.lat), Number(wFrom.lon), Number(wTo.lat), Number(wTo.lon)) +
          haversine(Number(wTo.lat), Number(wTo.lon), Number(drone.home.lat), Number(drone.home.lon));

        // 两处货物全部装齐后再逐站交付。
        const waypoints = [startPt, pFrom, wFrom, pTo, wTo, drone.home];
        let mergedPhys = 0;
        for (let i = 0; i < waypoints.length - 1; i++) {
          mergedPhys += haversine(Number(waypoints[i].lat), Number(waypoints[i].lon), Number(waypoints[i + 1].lat), Number(waypoints[i + 1].lon));
        }
        const incPhys = Math.max(0, mergedPhys - basePhys);
        const detourRatio = basePhys > 1 ? incPhys / basePhys : 0;

        // 只要满足顺路走廊（增量<=20%）或就近站点（<=proximityM），进入五道校验候选
        const nearEnough = minAnchorLogicalM <= proximityM;
        const withinCorridor = detourRatio <= MAX_DETOUR_RATIO;
        if (!nearEnough && detourRatio > 0.35) continue;

        const corridorPass = withinCorridor || (nearEnough && sameDir);
        const corridorNote = withinCorridor
          ? `落入主航线走廊 · 绕行增量 ${Math.round(detourRatio * 100)}% (≤20%)`
          : nearEnough
            ? `起终点就近命中 (${Math.round(minAnchorLogicalM)}m ≤ ${proximityM}m) · 同向捎带`
            : `绕行增量 ${Math.round(detourRatio * 100)}% 超出 20% 走廊阈值`;

        const item = evaluateCandidateChain(context, {
          mergeType: 'pre_work_piggyback',
          sceneTitle: '场景 A · 作业前顺路捎带',
          sceneBadge: '作业前捎带',
          drone,
          prof,
          primaryOrder: work,
          secondaryOrder: parcel,
          waypointPorts: waypoints,
          basePhysicalDistM: Math.max(basePhys, 100),
          incrementalPhysicalDistM: incPhys,
          sameDir,
          minAnchorLogicalM,
          proximityM,
          combinedWeightKg,
          corridorPass,
          corridorNote,
        });

        if (item.canMerge || !best) best = item;
        if (item.canMerge) break;
      }
      if (best && !state.ignoredMergePairs.has(best.pairKey) && !seenKeys.has(best.pairKey)) {
        seenKeys.add(best.pairKey);
        suggestions.push(best);
      }
    }
  }

  // ---------------- 场景 B：回程填空返（返航途中顺路接新单，消灭空返） ----------------
  const returningDrones = [...state.drones.values()].filter((d) =>
    ['returning', 'awaiting_return'].includes(d.phase) && !d.loadedStops?.length &&
    (!Array.isArray(d.chainedOrders) || d.chainedOrders.length === 0) &&
    droneComplianceOk(d, state.profiles.get(d.id))
  );

  for (const d of returningDrones) {
    const prof = state.profiles.get(d.id);
    const curPt = { lat: Number(d.lat), lon: Number(d.lon), id: d.toId || 'CUR' };
    const home = d.home;
    if (!home) continue;
    const directHomePhys = haversine(curPt.lat, curPt.lon, Number(home.lat), Number(home.lon));

    for (const order of pendingValid) {
      const oFrom = state.ports.get(order.from_port);
      const oTo = state.ports.get(order.to_port);
      if (!oFrom || !oTo) continue;

      const minAnchorPhysM = Math.min(
        haversine(curPt.lat, curPt.lon, Number(oFrom.lat), Number(oFrom.lon)),
        haversine(Number(home.lat), Number(home.lon), Number(oTo.lat), Number(oTo.lon))
      );
      const minAnchorLogicalM = minAnchorPhysM * DISTANCE_SCALE;
      const sameDir = isSameDirection(curPt, home, oFrom, oTo);

      const waypoints = [curPt, oFrom, oTo, home];
      const mergedPhys =
        haversine(curPt.lat, curPt.lon, Number(oFrom.lat), Number(oFrom.lon)) +
        haversine(Number(oFrom.lat), Number(oFrom.lon), Number(oTo.lat), Number(oTo.lon)) +
        haversine(Number(oTo.lat), Number(oTo.lon), Number(home.lat), Number(home.lon));
      const incPhys = Math.max(0, mergedPhys - directHomePhys);
      const detourRatio = directHomePhys > 80 ? incPhys / directHomePhys : 0;
      const nearEnough = minAnchorLogicalM <= proximityM;
      const withinCorridor = detourRatio <= MAX_DETOUR_RATIO;
      if (!nearEnough && detourRatio > 0.35) continue;

      const corridorPass = withinCorridor || (nearEnough && sameDir);
      const corridorNote = withinCorridor
        ? `返航走廊命中 · 绕行增量 ${Math.round(detourRatio * 100)}% (≤20%)`
        : nearEnough
          ? `距返航点/母巢 ${Math.round(minAnchorLogicalM)}m (≤${proximityM}m) · 顺路填空返`
          : `返航绕行 ${Math.round(detourRatio * 100)}% 超出 20% 阈值`;

      const item = evaluateCandidateChain(context, {
        mergeType: 'return_backhaul',
        sceneTitle: '场景 B · 回程顺路填空返',
        sceneBadge: '回程填空返',
        drone: d,
        prof,
        primaryOrder: null,
        secondaryOrder: order,
        waypointPorts: waypoints,
        basePhysicalDistM: Math.max(directHomePhys, 100),
        incrementalPhysicalDistM: incPhys,
        sameDir,
        minAnchorLogicalM,
        proximityM,
        combinedWeightKg: Number(order.weight_kg || 0),
        corridorPass,
        corridorNote,
      });

      if (!state.ignoredMergePairs.has(item.pairKey) && !seenKeys.has(item.pairKey)) {
        seenKeys.add(item.pairKey);
        suggestions.push(item);
      }
    }
  }

  // ---------------- 场景 C（文档三）：订单池散单拼满载 ----------------
  const scatterOrders = pendingValid.filter(o=>['lift','downlink'].includes(o.extra?.serviceType||'lift') && Number(o.weight_kg)>0 && Number(o.weight_kg)<maxCap);
  const expanded=new Set();
  let selectedGroup = null;
  for (let i = 0; i < scatterOrders.length; i++) {
    for (let j = i + 1; j < scatterOrders.length; j++) {
      const o1 = scatterOrders[i];
      const o2 = scatterOrders[j];
      if (o1.extra?.priorityBatch || o2.extra?.priorityBatch) {
        if (!o1.extra?.priorityBatch || !o2.extra?.priorityBatch || o1.to_port !== o2.to_port) continue;
      }
      if(o1.extra?.wave!==o2.extra?.wave||o1.extra?.batch!==o2.extra?.batch)continue;
      const f1 = state.ports.get(o1.from_port);
      const t1 = state.ports.get(o1.to_port);
      const f2 = state.ports.get(o2.from_port);
      const t2 = state.ports.get(o2.to_port);
      if (!f1 || !t1 || !f2 || !t2) continue;

      // 配对条件：同一起点 + 同终点或就近/中途顺路终点
      const sameOrigin = o1.from_port === o2.from_port;
      const originsNear = haversine(Number(f1.lat), Number(f1.lon), Number(f2.lat), Number(f2.lon)) * DISTANCE_SCALE <= proximityM;
      if (!sameOrigin && !originsNear) continue;

      const sameDir = isSameDirection(f1, t1, f2, t2);
      if (!sameDir) continue;

      // 按距起点从近到远排序送达顺序（先近后远，中途顺路卸货）
      const d1 = haversine(Number(f1.lat), Number(f1.lon), Number(t1.lat), Number(t1.lon));
      const d2 = haversine(Number(f1.lat), Number(f1.lon), Number(t2.lat), Number(t2.lon));
      const [first, second] = d1 <= d2 ? [o1, o2] : [o2, o1];
      const firstFrom = state.ports.get(first.from_port);
      const firstTo = state.ports.get(first.to_port);
      const secondTo = state.ports.get(second.to_port);
      const combinedWeight = Number(first.weight_kg || 0) + Number(second.weight_kg || 0);

      // 人工勾选时按整组载荷与完整航线选机，保留首个拒绝原因供复核。
      const extras = selected ? scatterOrders.filter(o => o !== first && o !== second) : [];
      if (selected && selected.size !== extras.length + 2) continue;
      if (extras.length && (!sameOrigin || extras.some(o =>
        o.from_port !== first.from_port || o.extra?.batch !== first.extra?.batch ||
        o.extra?.wave !== first.extra?.wave || o.extra?.priorityBatch !== first.extra?.priorityBatch ||
        (first.extra?.priorityBatch && o.to_port !== first.to_port) ||
        !state.ports.has(o.to_port) || !isSameDirection(firstFrom, secondTo, firstFrom, state.ports.get(o.to_port))
      ))) continue;
      const requiredWeight = extras.reduce((sum, o) => sum + Number(o.weight_kg), combinedWeight);
      const candidates = rankIdleDronesForMerge(context, requiredWeight, firstFrom, Math.max(d1, d2) * DISTANCE_SCALE / 1000);
      let best = null;
      for (const { drone, prof } of candidates) {
        const startPt = { lat: Number(drone.lat), lon: Number(drone.lon), id: drone.home?.id };
        const waypoints = firstTo.id === secondTo.id
          ? [startPt, firstFrom, firstTo, drone.home]
          : [startPt, firstFrom, firstTo, secondTo, drone.home];

        if (!sameOrigin) waypoints.splice(2, 0, state.ports.get(second.from_port));
        // 增量以原单单飞为基线，节省里程以两单各飞一趟为基线。
        const primaryPhys = routeLength([startPt, firstFrom, firstTo, drone.home]);
        const separatePhys = primaryPhys + routeLength([drone.home, state.ports.get(second.from_port), secondTo, drone.home]);
        const mergedPhys = routeLength(waypoints);
        const savedPhys = Math.max(0, separatePhys - mergedPhys);
        const destGapLogicalM = haversine(Number(firstTo.lat), Number(firstTo.lon), Number(secondTo.lat), Number(secondTo.lon)) * DISTANCE_SCALE;

        const corridorNote = !sameOrigin ? `就近取货 · 终点间距 ${Math.round(destGapLogicalM)}m` : firstTo.id === secondTo.id
          ? `同起同终拼满载 · 省空驶 ${((savedPhys * DISTANCE_SCALE) / 1000).toFixed(2)}km`
          : `同起点顺路串送 · 终点间距 ${Math.round(destGapLogicalM)}m · 省空驶 ${((savedPhys * DISTANCE_SCALE) / 1000).toFixed(2)}km`;

        const candidate = {
          mergeType: 'scatter_consolidation',
          sceneTitle: '散单拼满载 · 同机分送',
          sceneBadge: '散单拼满载',
          drone,
          prof,
          primaryOrder: first,
          secondaryOrder: second,
          waypointPorts: waypoints,
          basePhysicalDistM: primaryPhys,
          incrementalPhysicalDistM: Math.max(0, mergedPhys - primaryPhys),
          sameDir: true,
          minAnchorLogicalM: destGapLogicalM,
          proximityM,
          combinedWeightKg: combinedWeight,
          corridorPass: true,
          corridorNote,
        };
        if (selected && selected.size > 2) {
          const waypointPorts = [...waypoints.slice(0, -1), ...extras.map(o => state.ports.get(o.to_port)), drone.home];
          Object.assign(candidate, {
            additional: extras, combinedWeightKg: requiredWeight, waypointPorts,
            incrementalPhysicalDistM: Math.max(0, routeLength(waypointPorts) - primaryPhys),
            corridorNote: '同点装载 · 依次送达 ' + selected.size + ' 单',
          });
        }
        const item = evaluateCandidateChain(context, candidate);
        if (item.canMerge || !best) best = { candidate, item };
        if (item.canMerge) break;
      }
      if (!best) continue;
      const { candidate, item } = best;
      const { drone, prof, waypointPorts: waypoints, basePhysicalDistM: primaryPhys } = candidate;
      const ignored = state.ignoredMergePairs.has(item.pairKey);
      if (extras.length) {
        if (ignored) continue;
        if (!selectedGroup || (!selectedGroup.canMerge && item.canMerge)) selectedGroup = item;
        continue;
      }
      if (!ignored && !seenKeys.has(item.pairKey)) {
        seenKeys.add(item.pairKey);
        suggestions.push(item);
      }
      if (selected) continue;
      // 同一取货点沿已选走廊继续装货。保留双单候选，额外订单必须逐单展示并确认。
      if(state.mergeMaxOrders > 2 && sameOrigin && Object.entries(item.checks).every(([k, c]) => k === 'cost' || c.ok) && !expanded.has(first.id)){
        const additional=[];
        let load=combinedWeight;
        for(const other of scatterOrders){
          if (first.extra?.priorityBatch !== other.extra?.priorityBatch ||
              (first.extra?.priorityBatch && other.to_port !== first.to_port)) continue;
          if(other===first||other===second||other.from_port!==first.from_port||
             other.extra?.wave!==first.extra?.wave||other.extra?.batch!==first.extra?.batch||
             load+Number(other.weight_kg)>Number(prof.maxPayloadKg))continue;
          const dest=state.ports.get(other.to_port);
          if(!dest||!isSameDirection(firstFrom,secondTo,firstFrom,dest))continue;
          load+=Number(other.weight_kg);
          additional.push(other);
          if(additional.length + 2 >= state.mergeMaxOrders)break;
        }
        if(additional.length){
          expanded.add(first.id);
          const waypointPorts = [...waypoints.slice(0, -1), ...additional.map(o => state.ports.get(o.to_port)), drone.home];
          const chain=evaluateCandidateChain(context, {...candidate,additional,combinedWeightKg:load,
            waypointPorts, incrementalPhysicalDistM: Math.max(0, routeLength(waypointPorts) - primaryPhys),
            corridorNote:'同点装载 · 依次送达 '+(additional.length+2)+' 单'});
          const signature=[first.id,second.id,...additional.map(o=>o.id)].sort().join(',');
          if(chain.canMerge&&!seenKeys.has(signature)&&!state.ignoredMergePairs.has(chain.pairKey)){seenKeys.add(signature);suggestions.push(chain)}
        }
      }
    }
  }

  // 排序：可合并优先，优先把低于核算成本 的订单拼过门槛并尽可能拼满载，其次按多单数、满载率与增量毛利排序
  if (selectedGroup) suggestions.push(selectedGroup);
  suggestions.sort((a, b) => {
    if (a.canMerge !== b.canMerge) return a.canMerge ? -1 : 1;
    if (Boolean(a.metrics.rescuesSubThreshold) !== Boolean(b.metrics.rescuesSubThreshold)) {
      return a.metrics.rescuesSubThreshold ? -1 : 1;
    }
    return (
      b.additionalOrders.length - a.additionalOrders.length ||
      (b.metrics.loadFactorPct || 0) - (a.metrics.loadFactorPct || 0) ||
      (b.metrics.deltaMargin || 0) - (a.metrics.deltaMargin || 0)
    );
  });

  return {
    proximityM,
    suggestions: selected ? suggestions.filter(item => {
      const ids = [item.primaryOrder?.id, item.secondaryOrder.id, ...item.additionalOrders.map(o => o.id)].filter(Boolean);
      return ids.length === selected.size && ids.every(id => selected.has(id));
    }) : opts.includeAll ? suggestions : suggestions.slice(0, 6),
  };
}

function ignoreMergeSuggestion(pairKey) {
  ensureMergeState();
  if (!pairKey) throw new AppError('缺少建议标识 pairKey', 400);
  state.ignoredMergePairs.add(String(pairKey));
  return { ok: true, pairKey: String(pairKey) };
}

// Keep the stream compact. Fetch full checks only for the selected combination.
function mergeGroups(suggestions) {
  const groups = new Map();
  for (const item of suggestions) {
    const ids = [item.primaryOrder?.id, item.secondaryOrder.id, ...item.additionalOrders.map(o => o.id)].filter(Boolean).sort();
    const key = JSON.stringify(ids);
    if (!groups.has(key)) groups.set(key, { ids, pairKey: item.pairKey, canMerge: item.canMerge });
  }
  return [...groups.values()];
}

async function executeMergedDispatch({ pairKey, orderIds, primaryOrderId, secondaryOrderId, droneId, mergeType, mode = 'auto' }) {
  ensureMergeState();
  const secondary = await getDispatchOrder(secondaryOrderId);
  if (secondary.status !== 'pending') {
    throw dispatchConflict(`副单 ${secondary.id} 当前状态不可合并派单`);
  }
  const d = state.drones.get(droneId);
  const prof = state.profiles.get(droneId);
  if (!d || !droneComplianceOk(d, prof)) {
    throw dispatchConflict(`目标机体 ${droneId} 当前不可用或未通过合规准入`);
  }
  if (!evaluateCargoPurpose(secondary).ok) {
    throw dispatchConflict(`副单 ${secondary.id} 未通过用途合规闸门，严禁合并派单`);
  }

  // 强制重算五道校验，防止绕过前端直接调接口硬拼
  await loadModelCostMap(query).then(m=>{state.modelCosts=m}).catch(()=>{});
  const current = computeMergeSuggestions({includeAll:true, orderIds});
  const matched = current.suggestions.find((s) =>
    (pairKey ? s.pairKey===pairKey : !s.additionalOrders.length) &&
    s.mergeType === mergeType &&
    s.droneId === droneId &&
    s.secondaryOrder.id === secondaryOrderId &&
    ((s.primaryOrder?.id || null) === (primaryOrderId || null))
  );
  if (!matched) throw dispatchConflict('拼单建议已过期，请刷新重试');
  if (!matched.canMerge) {
    throw dispatchConflict(`五道校验未通过，禁止硬拼：${matched.rejectReason || '存在受限项'}`);
  }

  const effectiveMode = mode === 'confirm_b' ? 'confirm_b' : 'auto';
  if (!Array.isArray(d.chainedOrders)) d.chainedOrders = [];

  // 场景 B：回程填空返 —— 中断当前空载返航，直接派飞顺路新单
  if (mergeType === 'return_backhaul') {
    if (!['returning', 'awaiting_return', 'delivering', 'idle'].includes(d.phase)) {
      throw dispatchConflict(`${d.id} 当前不处于返航/可衔接状态`);
    }
    // 清理空返态，让 assign 接管该机
    if (d.phase === 'returning' || d.phase === 'awaiting_return') {
      d.phase = 'idle';
      d.stage = null;
      d.to = null;
      d.toId = null;
      d.waypoints = null;
      d.taskId = null;
      d.orderId = null;
      await query("UPDATE drone SET status='idle', current_task_id=NULL WHERE id=?", [d.id]);
    }
    secondary.confirmStatus = 'confirmed';
    secondary.hold = false;
    await query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=0 WHERE id=? AND status='pending'", [secondary.id]);
    const res = await assign(d, secondary, 2, effectiveMode, {
      allowHeld: true,
      businessOverride: resolveOverrideFlag(secondary, d.id, effectiveMode),
    });
    d.mergeIds=[secondary.id];
    pushAlert(
      'info',
      'MERGE_BACKHAUL',
      `${d.id} 已执行回程顺路填空返`,
      `中断空返并顺路承接订单 ${secondary.id}（${state.ports.get(secondary.from_port)?.name || secondary.from_port} → ${state.ports.get(secondary.to_port)?.name || secondary.to_port}）`,
      d.id,
      secondary.id,
      false
    );
    logEvent('dispatch', 1, d.id, { action: 'merge_return_backhaul', orderId: secondary.id });
    return { ok: true, mergeType, drone: d.id, dispatchedOrderId: secondary.id, chainedOrderId: null, ...res };
  }

  // 场景 A（作业前捎带）与场景 C（散单拼满载）
  if (!primaryOrderId) throw new AppError('缺少主单编号 primaryOrderId', 400);
  const primary = await getDispatchOrder(primaryOrderId);
  if (!evaluateCargoPurpose(primary).ok) {
    throw dispatchConflict(`主单 ${primary.id} 未通过用途合规闸门，严禁合并派单`);
  }

  // 一次锁定整组订单，所有取货点在首个交付点之前。
  if (primary.status === 'pending' && d.phase === 'idle') {
    const firstOrder = mergeType === 'pre_work_piggyback' ? secondary : primary;
    const secondOrder = mergeType === 'pre_work_piggyback' ? primary : secondary;

    const res = await assign(d, firstOrder, 2, effectiveMode, {
      allowHeld: true, mergedKm: matched.corridor.workloadKm,
      companions: [secondOrder,...await Promise.all(matched.additionalOrders.map(o=>getDispatchOrder(o.id)))],
    });
    logEvent('dispatch', 1, d.id, { action: mergeType, firstOrderId: firstOrder.id, secondOrderId: secondOrder.id });
    return { ok: true, mergeType, ...res, orderIds:[...d.mergeIds], dispatchedOrderId: firstOrder.id, chainedOrderId: secondOrder.id };
  }

  throw dispatchConflict(`主单 ${primary.id} 或机体 ${d.id} 状态已变更，请刷新后重试`);
}

async function dispatchNextChainedOrder(d) {
  if (!d || !Array.isArray(d.chainedOrders) || !d.chainedOrders.length || d._dispatchingChain) return false;
  if (state.weatherMeltdown.active || d.faultFrozen || d.maintenanceFrozen || d.manual) return false;
  const next = d.chainedOrders.shift();
  const order = state.orders.find((o) => o.id === next.orderId && o.status === 'pending');
  if (!order) return false;
  d._dispatchingChain = true;
  try {
    d.phase = 'idle';
    d.stage = null;
    d.taskId = null;
    d.orderId = null;
    await query("UPDATE drone SET status='idle', current_task_id=NULL WHERE id=?", [d.id]);
    await query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=0 WHERE id=? AND status='pending'", [order.id]);
    order.confirmStatus = 'confirmed';
    order.hold = false;
    const nextMode = next.mode || 'auto';
    await assign(d, order, 1, nextMode, {
      allowHeld: true,
      businessOverride: resolveOverrideFlag(order, d.id, nextMode),
    });
    pushAlert(
      'info',
      'CHAIN_NEXT_SORTIE',
      `${d.id} 顺路串飞自动衔接下一单 ${order.id}`,
      `上一单已完结，已自动起飞执飞合并单 ${order.id}（${state.ports.get(order.from_port)?.name || order.from_port} → ${state.ports.get(order.to_port)?.name || order.to_port}）`,
      d.id,
      order.id,
      false
    );
    return true;
  } catch (err) {
    order.hold = true;
    order.reason = err?.message || '串飞衔接失败，已退回待派池';
    pushAlert('warn', 'CHAIN_NEXT_FAILED', `${d.id} 串飞衔接失败`, `${order.id}：${order.reason}`, d.id, order.id, false);
    return false;
  } finally {
    delete d._dispatchingChain;
  }
}

module.exports = {
  computeMergeSuggestions,
  ignoreMergeSuggestion,
  mergeGroups,
  executeMergedDispatch,
  dispatchNextChainedOrder,
};
