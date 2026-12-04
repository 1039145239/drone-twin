const { parseOrderExtra } = require('./order_fulfillment');

function haversineKm(fromPortObj, toPortObj) {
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

function calcSettlementDetail(orderRow, portMap) {
  const ex = parseOrderExtra(orderRow.extra);
  const pFrom = portMap.get(orderRow.from_port);
  const pTo = portMap.get(orderRow.to_port);
  const kmVal = ex.km != null && Number.isFinite(Number(ex.km)) ? Number(ex.km) : haversineKm(pFrom, pTo);
  const km = Number(kmVal.toFixed(2));
  const kg = Number(orderRow.weight_kg || 0);
  const svc = ex.serviceType || 'lift';

  let baseFee = 80;
  let weightFee = Number((Math.max(0, kg - 5) * 5).toFixed(2));
  let distFee = Number((Math.max(0, km - 3) * 7).toFixed(2));
  let urgentFee = 0;

  if (svc === 'spray') {
    const acres = Math.max(3, Number(ex.acreage || 10));
    baseFee = 30;
    weightFee = Number((acres * 14).toFixed(2));
    distFee = 0;
    urgentFee = orderRow.priority === 'urgent' ? 25 : 0;
  } else if (svc === 'spread') {
    const acres = Math.max(3, Number(ex.acreage || 10));
    baseFee = 25;
    weightFee = Number((acres * 11).toFixed(2));
    distFee = 0;
    urgentFee = orderRow.priority === 'urgent' ? 25 : 0;
  }

  const formulaTotal = Number((baseFee + weightFee + distFee + urgentFee).toFixed(2));
  const total = svc === 'lift' ? formulaTotal : Number((Number(ex.amount) || formulaTotal).toFixed(2));

  return {
    km,
    kg,
    serviceType: svc,
    baseFee,
    weightFee,
    distFee,
    urgentFee,
    total,
    route: `${pFrom?.name || orderRow.from_port} → ${pTo?.name || orderRow.to_port}`,
    payMode: ex.payMode || 'credit',
    source: ex.source || 'c_manual',
    formulaText:
      svc === 'lift'
        ? `80 + max(0, ${kg} - 5) × 5 + max(0, ${km} - 3) × 7 = ¥${total}`
        : `${baseFee} + 作业面积计费${urgentFee ? ' + 加急25' : ''} = ¥${total}`,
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
