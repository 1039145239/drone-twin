const { parseOrderExtra } = require('./order_fulfillment');
const { logicalRouteKm, estimateOrderPricing } = require('../shared/pricing.mjs');

function calcSettlementDetail(orderRow, portMap) {
  const ex = parseOrderExtra(orderRow.extra);
  const pFrom = portMap.get(orderRow.from_port);
  const pTo = portMap.get(orderRow.to_port);
  const kmVal = ex.km != null && Number.isFinite(Number(ex.km)) ? Number(ex.km) : logicalRouteKm(pFrom, pTo);
  const svc = ex.serviceType || 'lift';
  const pricing = estimateOrderPricing({
    serviceType: svc,
    weightKg: orderRow.weight_kg,
    acreage: ex.acreage || 10,
    km: kmVal,
    priority: orderRow.priority,
    includeUrgentForLift: false,
  });

  const total = (svc === 'lift' || svc === 'downlink') ? pricing.total : Number((Number(ex.amount) || pricing.total).toFixed(2));

  return {
    km: pricing.km,
    kg: pricing.kg,
    serviceType: pricing.serviceType,
    baseFee: pricing.baseFee,
    weightFee: pricing.weightFee,
    distFee: pricing.distFee,
    urgentFee: pricing.urgentFee,
    total,
    route: `${pFrom?.name || orderRow.from_port} → ${pTo?.name || orderRow.to_port}`,
    payMode: ex.payMode || 'credit',
    source: ex.source || 'c_manual',
    formulaText:
      svc === 'lift'
        ? `80 + max(0, ${pricing.kg} - 5) × 5 + max(0, ${pricing.km} - 3) × 7 = ¥${total}`
        : svc === 'downlink'
          ? `回程顺路搭载 15 + max(0, ${pricing.kg} - 3) × 2${pricing.urgentFee ? ' + 加急15' : ''} = ¥${total}`
          : svc === 'patrol'
            ? `植保巡田 ${pricing.baseFee} + ${pricing.acres}亩 × 5${pricing.urgentFee ? ' + 加急25' : ''} = ¥${total}`
            : `${pricing.baseFee} + 作业面积计费${pricing.urgentFee ? ' + 加急25' : ''} = ¥${total}`,
  };
}

function orderQuote(order, ports) {
  const extra = parseOrderExtra(order.extra);
  if (extra.amount != null && Number.isFinite(Number(extra.amount)) && Number(extra.amount) >= 0) {
    return Number(Number(extra.amount).toFixed(2));
  }
  return calcSettlementDetail({ ...order, weight_kg: extra.originalKg ?? extra.totalKg ?? order.weight_kg }, ports).total;
}

function allocateSortieRevenue(quote, weights) {
  const priceCents = Math.round(quote * 100);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isFinite(priceCents) || priceCents < 0 || !totalWeight || weights.some((weight) => !(weight > 0))) return null;
  let cumulativeWeight = 0;
  let allocated = 0;
  return weights.map((weight, index) => {
    cumulativeWeight += weight;
    const cumulativeCents = index === weights.length - 1 ? priceCents : Math.round(priceCents * cumulativeWeight / totalWeight);
    const share = (cumulativeCents - allocated) / 100;
    allocated = cumulativeCents;
    return share;
  });
}

module.exports = { calcSettlementDetail, orderQuote, allocateSortieRevenue };
