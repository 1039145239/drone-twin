/**
 * 统一订单计价与服务口径（前后端共用 Single Source of Truth）
 * 同时被 Node（require）与 Vite ESM（import）加载。
 */

export const PRICING_RULES = {
  lift: {
    label: '无人机吊运',
    baseFee: 50,
    minWeightKg: 5,
    weightStepFee: 5,
    freeKm: 3,
    kmStepFee: 7,
    urgentFee: 25,
  },
  spray: {
    label: '无人机打药',
    baseFee: 30,
    minAcres: 3,
    perAcreFee: 14,
    urgentFee: 25,
  },
  spread: {
    label: '无人机撒肥',
    baseFee: 25,
    minAcres: 3,
    perAcreFee: 11,
    fertilizerPerKg: 0.4,
    urgentFee: 25,
  },
  patrol: {
    label: '植保巡田',
    baseFee: 20,
    minAcres: 3,
    perAcreFee: 5,
    urgentFee: 25,
  },
  downlink: {
    label: '顺路下行包裹',
    baseFee: 15,
    minWeightKg: 3,
    maxWeightKg: 15,
    weightStepFee: 2,
    freeKm: 99,
    kmStepFee: 0,
    urgentFee: 15,
  },
};

export const SERVICE_LABELS = {
  lift: PRICING_RULES.lift.label,
  spray: PRICING_RULES.spray.label,
  spread: PRICING_RULES.spread.label,
  patrol: PRICING_RULES.patrol.label,
  downlink: PRICING_RULES.downlink.label,
};

export function serviceLabelFor(serviceType) {
  return SERVICE_LABELS[serviceType] || SERVICE_LABELS.lift;
}

export const DISTANCE_SCALE = 4.2;

export function haversineKm(fromPortObj, toPortObj) {
  if (!fromPortObj || !toPortObj) return 1.2;
  const R = 6371000;
  const p = Math.PI / 180;
  const dLat = (Number(toPortObj.lat) - Number(fromPortObj.lat)) * p;
  const dLon = (Number(toPortObj.lon) - Number(fromPortObj.lon)) * p;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(Number(fromPortObj.lat) * p) * Math.cos(Number(toPortObj.lat) * p) * Math.sin(dLon / 2) ** 2;
  return (2 * R * Math.asin(Math.sqrt(a))) / 1000;
}

export function logicalRouteKm(fromPortObj, toPortObj) {
  return Number((haversineKm(fromPortObj, toPortObj) * DISTANCE_SCALE).toFixed(2));
}

export function logicalDistM(rawMeters) {
  const n = Number(rawMeters);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * DISTANCE_SCALE);
}

export function estimateOrderPricing({
  serviceType = 'lift',
  weightKg = 0,
  acreage = 0,
  km = 1.2,
  priority = 'normal',
  fertilizerKg = 0,
  includeUrgentForLift = true,
} = {}) {
  const svc = PRICING_RULES[serviceType] ? serviceType : 'lift';
  const safeKm = Number(Number(km).toFixed(2));
  const safeKg = Number(weightKg || 0);
  const safeAcres = Number(acreage || 0);
  const rule = PRICING_RULES[svc];

  let baseFee = rule.baseFee;
  let weightFee = 0;
  let distFee = 0;
  let urgentFee = 0;
  let desc = '';

  if (svc === 'spray') {
    const billedAcres = Math.max(rule.minAcres, safeAcres || 10);
    weightFee = Number((billedAcres * rule.perAcreFee).toFixed(2));
    urgentFee = priority === 'urgent' ? rule.urgentFee : 0;
    desc = `调度费¥${rule.baseFee} + ${safeAcres}亩 × ¥${rule.perAcreFee}/亩`;
  } else if (svc === 'spread') {
    const billedAcres = Math.max(rule.minAcres, safeAcres || 10);
    const fertFee = Math.max(0, Number(fertilizerKg || 0)) * rule.fertilizerPerKg;
    weightFee = Number((billedAcres * rule.perAcreFee + fertFee).toFixed(2));
    urgentFee = priority === 'urgent' ? rule.urgentFee : 0;
    desc = `调度费¥${rule.baseFee} + ${safeAcres}亩 × ¥${rule.perAcreFee}/亩`;
  } else if (svc === 'patrol') {
    const billedAcres = Math.max(rule.minAcres, safeAcres || 15);
    weightFee = Number((billedAcres * rule.perAcreFee).toFixed(2));
    urgentFee = priority === 'urgent' ? rule.urgentFee : 0;
    desc = `巡田调度¥${rule.baseFee} + ${billedAcres}亩 × ¥${rule.perAcreFee}/亩`;
  } else if (svc === 'downlink') {
    const billedKg = Math.max(1, Math.min(rule.maxWeightKg, safeKg || 5));
    weightFee = Number((Math.max(0, billedKg - rule.minWeightKg) * rule.weightStepFee).toFixed(2));
    distFee = 0;
    urgentFee = includeUrgentForLift && priority === 'urgent' ? rule.urgentFee : 0;
    desc = `回程顺路搭载 · 起步¥${rule.baseFee}(含${rule.minWeightKg}kg) + ${billedKg}kg普惠下行`;
  } else {
    weightFee = Number((Math.max(0, safeKg - rule.minWeightKg) * rule.weightStepFee).toFixed(2));
    distFee = Number((Math.max(0, safeKm - rule.freeKm) * rule.kmStepFee).toFixed(2));
    urgentFee = includeUrgentForLift && priority === 'urgent' ? rule.urgentFee : 0;
    desc = `起步¥${rule.baseFee}(含${rule.minWeightKg}kg) + 载重${safeKg}kg + 航距${safeKm.toFixed(1)}km`;
  }

  if (urgentFee > 0) desc += ` + 加急¥${urgentFee}`;
  const total = Number((baseFee + weightFee + distFee + urgentFee).toFixed(2));
  return {
    serviceType: svc,
    km: safeKm,
    kg: safeKg,
    acres: safeAcres,
    baseFee,
    weightFee,
    distFee,
    urgentFee,
    total,
    roundedTotal: Math.round(total),
    desc,
  };
}
