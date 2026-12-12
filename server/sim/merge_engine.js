const { query } = require('../db');
const { AppError } = require('../lib/errors');
const { evaluateCargoPurpose } = require('../../shared/compliance.mjs');
const { orderQuote } = require('../order_pricing');
const { checkBooking, checkRoster, checkProfilePermission } = require('../dispatch_policy');
const { loadModelCostMap, resolveModelCostParam } = require('../model_costs');
const {
  state,
  DISTANCE_SCALE,
  CRUISE_MPS,
  BATTERY_PER_M,
  B_MIN_HEALTH,
  pushAlert,
  logEvent,
  dispatchConflict,
} = require('./state');
const { haversine, planSafePath } = require('./pathfinding');
const { assign, getDispatchOrder, getMaxApprovedPayloadKg, scoreCandidates } = require('./dispatch_engine');

function resolveOverrideFlag(order, droneId, mode) {
  const cands = scoreCandidates(order, { mode });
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
  if (order.etaTargetAt && now + durationMs > order.etaTargetAt) {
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

function evaluateCandidateChain({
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
}) {
  const now = Date.now();
  const segments = [];
  let totalPhysicalM = 0;
  let allPathOk = !state.weatherMeltdown.active;
  let pathDetoured = false;
  let pathBlocker = state.weatherMeltdown.active ? '气象熔断停飞' : null;

  for (let i = 0; i < waypointPorts.length - 1; i++) {
    const seg = planSegment(waypointPorts[i], waypointPorts[i + 1], i === 0);
    segments.push(seg);
    totalPhysicalM += seg.ok
      ? seg.distM
      : haversine(Number(waypointPorts[i].lat), Number(waypointPorts[i].lon), Number(waypointPorts[i + 1].lat), Number(waypointPorts[i + 1].lon));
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
  const needPct = Math.ceil(totalPhysicalM * BATTERY_PER_M * 1.25);
  const currentBat = Number(drone.battery || 0);
  const batteryReservePct = Number((currentBat - needPct).toFixed(1));
  const batteryOk = batteryReservePct >= SAFETY_BATTERY_MARGIN_PCT;

  // 2) 作业半径校验（按机直线作业半径圈）
  const maxRadiusM = Number(prof.radiusKm || 12) * 1000;
  let maxEndpointLogicalM = 0;
  for (const pt of waypointPorts) {
    if (!pt || !drone.home) continue;
    const dM = haversine(Number(drone.home.lat), Number(drone.home.lon), Number(pt.lat), Number(pt.lon)) * DISTANCE_SCALE;
    if (dM > maxEndpointLogicalM) maxEndpointLogicalM = dM;
  }
  const radiusOk = maxEndpointLogicalM <= maxRadiusM;

  // 3) 载荷 & 时效 & 空域服务权限校验
  const maxPayloadKg = Number(prof.maxPayloadKg || 50);
  const payloadOk = combinedWeightKg <= maxPayloadKg;
  const loadFactorPct = Math.min(100, Math.round((combinedWeightKg / Math.max(1, maxPayloadKg)) * 100));
  const estDurationMs = Math.ceil((totalPhysicalM / CRUISE_MPS + 90) * 1000);
  const rosterErr = checkRoster(prof.weeklySlots, now, estDurationMs);
  const primaryTimeErr = primaryOrder ? checkOrderTimeWindow(primaryOrder, estDurationMs, now) : null;
  const secondaryTimeErr = checkOrderTimeWindow(secondaryOrder, estDurationMs, now);
  const portIds = [
    drone.home?.id,
    primaryOrder?.from_port,
    primaryOrder?.to_port,
    secondaryOrder.from_port,
    secondaryOrder.to_port,
  ].filter(Boolean);
  const permErrs = [
    ...(primaryOrder ? checkProfilePermission(prof, state.ports, portIds, primaryOrder.extra?.serviceType || 'lift') : []),
    ...checkProfilePermission(prof, state.ports, portIds, secondaryOrder.extra?.serviceType || 'lift'),
  ];
  const etaOk = !rosterErr && !primaryTimeErr && !secondaryTimeErr && !permErrs.length;
  const etaReason = primaryTimeErr || secondaryTimeErr || rosterErr || permErrs[0] || `预计 ${Math.max(2, Math.round(estDurationMs / 60000))} 分钟送达`;

  // 4) 成本（增量毛利 >= 0）
  const secondaryRevenue = Number(orderQuote(secondaryOrder, state.ports) || 0);
  const incrementalCost = estimateMarginalCostYuan(incrementalPhysicalDistM, prof.model || drone.model);
  const deltaMargin = Number((secondaryRevenue - incrementalCost).toFixed(2));
  const costOk = deltaMargin >= 0;

  // 路径总评
  const pathOk = allPathOk && !permErrs.some((e) => e.includes('空域'));

  let checks;
  let canMerge;
  let rejectReasons = [];

  if (mergeType === 'scatter_consolidation') {
    // 文档三：散单拼满载 4 道校验（路径、电量续航、作业半径、时效/载荷）
    const timePayloadOk = etaOk && payloadOk;
    checks = {
      path: {
        ok: pathOk,
        label: '路径绕飞',
        detail: pathOk ? (pathDetoured ? '禁飞区可绕飞' : '航线净空可行') : (pathBlocker || '航线受阻'),
      },
      battery: {
        ok: batteryOk,
        label: '电量续航',
        detail: batteryOk
          ? `总程 ${totalLogicalKm}km · 余量 ${batteryReservePct}% (≥20%)`
          : `余量仅 ${batteryReservePct}% (<20%安全线)`,
      },
      radius: {
        ok: radiusOk,
        label: '作业半径',
        detail: radiusOk
          ? `最远 ${(maxEndpointLogicalM / 1000).toFixed(2)}/${Number(prof.radiusKm || 12).toFixed(1)}km`
          : `超出半径 ${(maxEndpointLogicalM / 1000).toFixed(2)}>${Number(prof.radiusKm || 12).toFixed(1)}km`,
      },
      etaPayload: {
        ok: timePayloadOk,
        label: '时效与载荷',
        detail: !payloadOk
          ? `叠加超载 ${combinedWeightKg}/${maxPayloadKg}kg`
          : etaOk
            ? `${combinedWeightKg}/${maxPayloadKg}kg(${loadFactorPct}%) · ${etaReason}`
            : etaReason,
      },
    };
    if (!pathOk) rejectReasons.push(`路径：${checks.path.detail}`);
    if (!batteryOk) rejectReasons.push(`电量：${checks.battery.detail}`);
    if (!radiusOk) rejectReasons.push(`半径：${checks.radius.detail}`);
    if (!timePayloadOk) rejectReasons.push(`时效/载荷：${checks.etaPayload.detail}`);
    canMerge = pathOk && batteryOk && radiusOk && timePayloadOk && sameDir;
  } else {
    // 文档一：顺路合并（场景 A 作业前捎带 / 场景 B 回程填空返）4 道校验（成本、电量、路径、载荷/时效）
    const payloadEtaOk = payloadOk && etaOk && radiusOk;
    checks = {
      cost: {
        ok: costOk,
        label: '增量成本',
        detail: costOk ? `增量毛利 +¥${deltaMargin.toFixed(2)}` : `增量毛利 ¥${deltaMargin.toFixed(2)} < 0`,
      },
      battery: {
        ok: batteryOk,
        label: '电量余量',
        detail: batteryOk
          ? `余量 ${batteryReservePct}% (≥20%安全线)`
          : `余量 ${batteryReservePct}% (<20%安全线)`,
      },
      path: {
        ok: pathOk,
        label: '路径绕飞',
        detail: pathOk ? (pathDetoured ? '禁飞区绕飞可行' : '适飞走廊净空') : (pathBlocker || '航线受阻'),
      },
      etaPayload: {
        ok: payloadEtaOk,
        label: '载荷/时效',
        detail: !payloadOk
          ? `叠加超载 ${combinedWeightKg}/${maxPayloadKg}kg`
          : !radiusOk
            ? `超出作业半径 ${Number(prof.radiusKm || 12).toFixed(1)}km`
            : etaOk
              ? `${combinedWeightKg}/${maxPayloadKg}kg · ${etaReason}`
              : etaReason,
      },
    };
    if (!costOk) rejectReasons.push(`成本：${checks.cost.detail}`);
    if (!batteryOk) rejectReasons.push(`电量：${checks.battery.detail}`);
    if (!pathOk) rejectReasons.push(`路径：${checks.path.detail}`);
    if (!payloadEtaOk) rejectReasons.push(`载荷/时效：${checks.etaPayload.detail}`);
    if (!corridorPass) rejectReasons.push(corridorNote);
    if (!sameDir) rejectReasons.push('方向逆行绕远');
    canMerge = costOk && batteryOk && pathOk && payloadEtaOk && corridorPass && sameDir;
  }

  const pairKey = `${mergeType}:${primaryOrder ? primaryOrder.id : drone.id}:${secondaryOrder.id}:${drone.id}`;
  return {
    pairKey,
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
      minAnchorDistM: Math.round(minAnchorLogicalM),
      proximityThresholdM: proximityM,
      sameDirection: sameDir,
      note: corridorNote,
    },
    metrics: {
      deltaMargin,
      secondaryRevenue,
      incrementalCost,
      batteryReservePct,
      currentBatteryPct: Number(currentBat.toFixed(1)),
      needBatteryPct: needPct,
      combinedWeightKg,
      maxPayloadKg,
      loadFactorPct,
    },
    checks,
    canMerge,
    rejectReason: rejectReasons.join('；') || null,
  };
}

function pickBestIdleDroneForMerge(requiredWeightKg, anchorPort) {
  let best = null;
  let bestScore = -Infinity;
  for (const d of state.drones.values()) {
    if (d.phase !== 'idle' || d._assigning) continue;
    const prof = state.profiles.get(d.id);
    if (!droneComplianceOk(d, prof)) continue;
    if (Number(prof.maxPayloadKg || 50) < requiredWeightKg) continue;
    if (Number(prof.healthScore || 0) < B_MIN_HEALTH) continue;
    const dist = anchorPort ? haversine(Number(d.lat), Number(d.lon), Number(anchorPort.lat), Number(anchorPort.lon)) : 0;
    const score = Number(d.battery || 0) * 2 - dist * 0.04 - (Number(prof.batteryCycles || 0) > 180 ? 35 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { drone: d, prof };
    }
  }
  return best;
}

function computeMergeSuggestions(opts = {}) {
  ensureMergeState();
  const proximityM = Number.isFinite(Number(opts.proximityM))
    ? Math.max(100, Math.min(2000, Math.round(Number(opts.proximityM))))
    : state.mergeProximityM;

  const suggestions = [];
  const seenKeys = new Set();
  const maxCap = getMaxApprovedPayloadKg();

  const pendingValid = state.orders.filter((o) =>
    o.status === 'pending' &&
    !o._assigning &&
    !o._splitting &&
    !o.extra?.splitGroupId &&
    !isChainedOrder(o.id) &&
    Number(o.weight_kg || 0) <= maxCap &&
    evaluateCargoPurpose(o).ok
  );

  // ---------------- 场景 A：作业前捎带（植保/打药/撒肥/巡田 + 顺路包裹） ----------------
  const workOrders = state.orders.filter((o) => {
    const svc = String(o.extra?.serviceType || 'lift').toLowerCase();
    return ['spray', 'spread', 'patrol'].includes(svc) &&
      ['pending', 'awaiting_b', 'assigned', 'in_flight'].includes(o.status) &&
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
    let drone = work.assignedDrone ? state.drones.get(work.assignedDrone) : null;
    let prof = drone ? state.profiles.get(drone.id) : null;
    if (drone && (!droneComplianceOk(drone, prof) || (Array.isArray(drone.chainedOrders) && drone.chainedOrders.length > 0))) {
      continue;
    }
    if (!drone) {
      const picked = pickBestIdleDroneForMerge(Number(work.weight_kg || 10), wFrom);
      if (!picked) continue;
      drone = picked.drone;
      prof = picked.prof;
    }

    for (const parcel of piggybackParcels) {
      if (parcel.id === work.id) continue;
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

      const startPt = { lat: Number(drone.lat), lon: Number(drone.lon), id: drone.home?.id };
      const basePhys =
        haversine(startPt.lat, startPt.lon, Number(wFrom.lat), Number(wFrom.lon)) +
        haversine(Number(wFrom.lat), Number(wFrom.lon), Number(wTo.lat), Number(wTo.lon)) +
        haversine(Number(wTo.lat), Number(wTo.lon), Number(drone.home.lat), Number(drone.home.lon));

      // 先取送顺路包裹 -> 再赴植保作业点 -> 回巢（或已起飞作业机先完成当前段再顺路取送）
      const waypoints = work.status === 'pending'
        ? [startPt, pFrom, pTo, wFrom, wTo, drone.home]
        : [startPt, wTo, pFrom, pTo, drone.home];
      let mergedPhys = 0;
      for (let i = 0; i < waypoints.length - 1; i++) {
        mergedPhys += haversine(Number(waypoints[i].lat), Number(waypoints[i].lon), Number(waypoints[i + 1].lat), Number(waypoints[i + 1].lon));
      }
      const incPhys = Math.max(0, mergedPhys - basePhys);
      const detourRatio = basePhys > 1 ? incPhys / basePhys : 0;

      // 只要满足顺路走廊（增量<=20%）或就近站点（<=proximityM），进入四道校验候选
      const nearEnough = minAnchorLogicalM <= proximityM;
      const withinCorridor = detourRatio <= MAX_DETOUR_RATIO;
      if (!nearEnough && detourRatio > 0.35) continue;

      const corridorPass = withinCorridor || (nearEnough && sameDir);
      const corridorNote = withinCorridor
        ? `落入主航线走廊 · 绕行增量 ${Math.round(detourRatio * 100)}% (≤20%)`
        : nearEnough
          ? `起终点就近命中 (${Math.round(minAnchorLogicalM)}m ≤ ${proximityM}m) · 同向捎带`
          : `绕行增量 ${Math.round(detourRatio * 100)}% 超出 20% 走廊阈值`;

      const item = evaluateCandidateChain({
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
        combinedWeightKg: Math.max(Number(work.weight_kg || 0), Number(parcel.weight_kg || 0)),
        corridorPass,
        corridorNote,
      });

      if (!state.ignoredMergePairs.has(item.pairKey) && !seenKeys.has(item.pairKey)) {
        seenKeys.add(item.pairKey);
        suggestions.push(item);
      }
    }
  }

  // ---------------- 场景 B：回程填空返（返航途中顺路接新单，消灭空返） ----------------
  const returningDrones = [...state.drones.values()].filter((d) =>
    ['returning', 'awaiting_return', 'delivering'].includes(d.phase) &&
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

      const item = evaluateCandidateChain({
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
  const scatterOrders = pendingValid.filter((o) => Number(o.weight_kg || 0) <= Math.floor(maxCap * 0.8));
  for (let i = 0; i < scatterOrders.length; i++) {
    for (let j = i + 1; j < scatterOrders.length; j++) {
      const o1 = scatterOrders[i];
      const o2 = scatterOrders[j];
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

      // 优先挑选刚好能装下两单的空闲合规机；若全队均超载，仍用最大机型算一遍用于展示「超载不硬拼」原因
      const picked = pickBestIdleDroneForMerge(combinedWeight, firstFrom) || pickBestIdleDroneForMerge(1, firstFrom);
      if (!picked) continue;

      const { drone, prof } = picked;
      const startPt = { lat: Number(drone.lat), lon: Number(drone.lon), id: drone.home?.id };
      const waypoints = firstTo.id === secondTo.id
        ? [startPt, firstFrom, firstTo, drone.home]
        : [startPt, firstFrom, firstTo, secondTo, drone.home];

      const separatePhys =
        haversine(startPt.lat, startPt.lon, Number(firstFrom.lat), Number(firstFrom.lon)) +
        d1 +
        haversine(Number(firstTo.lat), Number(firstTo.lon), Number(drone.home.lat), Number(drone.home.lon)) +
        haversine(Number(drone.home.lat), Number(drone.home.lon), Number(f2.lat), Number(f2.lon)) +
        d2 +
        haversine(Number(secondTo.lat), Number(secondTo.lon), Number(drone.home.lat), Number(drone.home.lon));

      let mergedPhys = 0;
      for (let k = 0; k < waypoints.length - 1; k++) {
        mergedPhys += haversine(Number(waypoints[k].lat), Number(waypoints[k].lon), Number(waypoints[k + 1].lat), Number(waypoints[k + 1].lon));
      }
      const savedPhys = Math.max(0, separatePhys - mergedPhys);
      const destGapLogicalM = haversine(Number(firstTo.lat), Number(firstTo.lon), Number(secondTo.lat), Number(secondTo.lon)) * DISTANCE_SCALE;

      const corridorNote = firstTo.id === secondTo.id
        ? `同起同终拼满载 · 省空驶 ${((savedPhys * DISTANCE_SCALE) / 1000).toFixed(2)}km`
        : `同起点顺路串送 · 终点间距 ${Math.round(destGapLogicalM)}m · 省空驶 ${((savedPhys * DISTANCE_SCALE) / 1000).toFixed(2)}km`;

      const item = evaluateCandidateChain({
        mergeType: 'scatter_consolidation',
        sceneTitle: '散单拼满载 · 同向串飞',
        sceneBadge: '散单拼满载',
        drone,
        prof,
        primaryOrder: first,
        secondaryOrder: second,
        waypointPorts: waypoints,
        basePhysicalDistM: Math.max(separatePhys, 100),
        incrementalPhysicalDistM: Math.max(0, mergedPhys - (separatePhys - savedPhys)),
        sameDir: true,
        minAnchorLogicalM: destGapLogicalM,
        proximityM,
        combinedWeightKg: combinedWeight,
        corridorPass: true,
        corridorNote,
      });

      if (!state.ignoredMergePairs.has(item.pairKey) && !seenKeys.has(item.pairKey)) {
        seenKeys.add(item.pairKey);
        suggestions.push(item);
      }
    }
  }

  // 排序：可合并优先，其次按顺路场景优先级与增量毛利/满载率排序，最多返回 6 条避免撑爆右栏
  suggestions.sort((a, b) => {
    if (a.canMerge !== b.canMerge) return a.canMerge ? -1 : 1;
    return (b.metrics.deltaMargin || 0) - (a.metrics.deltaMargin || 0);
  });

  return {
    proximityM,
    suggestions: suggestions.slice(0, 6),
  };
}

function ignoreMergeSuggestion(pairKey) {
  ensureMergeState();
  if (!pairKey) throw new AppError('缺少建议标识 pairKey', 400);
  state.ignoredMergePairs.add(String(pairKey));
  return { ok: true, pairKey: String(pairKey) };
}

function setMergeProximity(proximityM) {
  ensureMergeState();
  const next = Math.max(100, Math.min(2000, Math.round(Number(proximityM || DEFAULT_PROXIMITY_M))));
  state.mergeProximityM = next;
  return computeMergeSuggestions({ proximityM: next });
}

async function executeMergedDispatch({ primaryOrderId, secondaryOrderId, droneId, mergeType, mode = 'auto' }) {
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

  // 强制重算四道校验，防止绕过前端直接调接口硬拼
  const current = computeMergeSuggestions();
  const matched = current.suggestions.find((s) =>
    s.mergeType === mergeType &&
    s.droneId === droneId &&
    s.secondaryOrder.id === secondaryOrderId &&
    ((s.primaryOrder?.id || null) === (primaryOrderId || null))
  );
  if (matched && !matched.canMerge) {
    throw dispatchConflict(`四道校验未通过，禁止硬拼：${matched.rejectReason || '存在受限项'}`);
  }

  await loadModelCostMap(query).then((m) => { state.modelCosts = m; }).catch(() => {});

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

  // 场景 A 若主单尚未派单：先派顺路包裹，再自动串飞植保主单（“先取顺路包裹送包裹 -> 再作业，一机两单”）
  // 场景 C 若两单均 pending：先派近点主单，再自动串飞第二单（“一机同向串飞拼满载”）
  if (primary.status === 'pending' && d.phase === 'idle') {
    const firstOrder = mergeType === 'pre_work_piggyback' ? secondary : primary;
    const secondOrder = mergeType === 'pre_work_piggyback' ? primary : secondary;

    firstOrder.confirmStatus = 'confirmed';
    firstOrder.hold = false;
    secondOrder.confirmStatus = 'confirmed';
    secondOrder.hold = true;
    await query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=0 WHERE id=? AND status='pending'", [firstOrder.id]);
    await query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=1 WHERE id=? AND status='pending'", [secondOrder.id]);

    const res = await assign(d, firstOrder, 2, effectiveMode, {
      allowHeld: true,
      businessOverride: resolveOverrideFlag(firstOrder, d.id, effectiveMode),
    });
    d.chainedOrders.push({
      orderId: secondOrder.id,
      mode: 'auto',
      mergeType,
      label: mergeType === 'pre_work_piggyback' ? '作业前捎带·续飞主单' : '散单拼满载·续飞第二单',
    });

    pushAlert(
      'info',
      mergeType === 'pre_work_piggyback' ? 'MERGE_PRE_WORK' : 'MERGE_SCATTER',
      `${d.id} 已确认一机两单合并串飞`,
      `先执飞 ${firstOrder.id}，送达后自动无缝衔接 ${secondOrder.id}（同机串飞、逐单回单结算）`,
      d.id,
      firstOrder.id,
      false
    );
    logEvent('dispatch', 1, d.id, { action: mergeType, firstOrderId: firstOrder.id, secondOrderId: secondOrder.id });
    return {
      ok: true,
      mergeType,
      drone: d.id,
      dispatchedOrderId: firstOrder.id,
      chainedOrderId: secondOrder.id,
      ...res,
    };
  }

  // 若主单已在执飞 / 待 B 确认，将顺路副单挂载到该机的串飞队列，原单完单后自动无缝衔接起飞
  if (['awaiting_b', 'assigned', 'in_flight'].includes(primary.status) && primary.assignedDrone === d.id) {
    secondary.confirmStatus = 'confirmed';
    secondary.hold = true;
    await query("UPDATE delivery_order SET confirm_status='confirmed', dispatch_hold=1 WHERE id=? AND status='pending'", [secondary.id]);
    d.chainedOrders.push({
      orderId: secondary.id,
      mode: 'auto',
      mergeType,
      label: '顺路捎带·完单无缝衔接',
    });
    pushAlert(
      'info',
      'MERGE_CHAINED',
      `${d.id} 已挂接顺路合并单 ${secondary.id}`,
      `主单 ${primary.id} 完成后将自动衔接执飞顺路单 ${secondary.id}，免返巢直飞提效`,
      d.id,
      secondary.id,
      false
    );
    logEvent('dispatch', 1, d.id, { action: `${mergeType}_chained`, primaryOrderId: primary.id, secondaryOrderId: secondary.id });
    return {
      ok: true,
      mergeType,
      drone: d.id,
      dispatchedOrderId: primary.id,
      chainedOrderId: secondary.id,
      chained: true,
    };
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
  setMergeProximity,
  executeMergedDispatch,
  dispatchNextChainedOrder,
};
