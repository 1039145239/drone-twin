/**
 * 机型基础成本参数与单机动态成本引擎（独立存储于 drone_model_cost 表）
 * 算法规则：
 *   设备年折旧 = 购机价 ÷ 折旧年限
 *   单次电池分摊 = 电池单价 ÷ 电池循环 × 配套电池数量
 *   年电池损耗 = 单次电池分摊 × 这台飞机本年架次
 *   这台飞机年度总成本 = 折旧 + 电池损耗 + 保险 + 飞手运维
 *   动态单次成本（用于 C 岗第⑤项评估下一架次） = 年度固定成本 ÷ (本年架次 + 1) + 单次电池分摊
 */

const { dayKey } = require('./order_reporting');

const DEFAULT_MODEL_COSTS = [
  {
    model: 'DJI T100S',
    purchase_price: 49000,
    battery_price: 5200,
    battery_cycles: 300,
    insurance_year: 1000,
    pilot_year: 18000,
    amort_years: 5,
    battery_count: 2,
  },
  {
    model: 'DJI FlyCart 30',
    purchase_price: 125000,
    battery_price: 7200,
    battery_cycles: 300,
    insurance_year: 2200,
    pilot_year: 22000,
    amort_years: 5,
    battery_count: 2,
  },
  {
    model: 'XAG P150',
    purchase_price: 44000,
    battery_price: 4800,
    battery_cycles: 300,
    insurance_year: 900,
    pilot_year: 17000,
    amort_years: 5,
    battery_count: 2,
  },
];

function canonicalModelKey(model) {
  return String(model || '').trim().toLowerCase().replace(/\s+/g, '');
}

function normalizeModelCostRow(row) {
  if (!row) return null;
  return {
    model: String(row.model || 'DJI T100S').trim(),
    purchase_price: Number(row.purchase_price ?? 49000),
    battery_price: Number(row.battery_price ?? 5200),
    battery_cycles: Math.max(1, Math.round(Number(row.battery_cycles || 300))),
    insurance_year: Number(row.insurance_year ?? 1000),
    pilot_year: Number(row.pilot_year ?? 18000),
    amort_years: Math.max(1, Math.round(Number(row.amort_years || 5))),
    battery_count: Math.max(1, Math.round(Number(row.battery_count || 2))),
  };
}

function defaultModelCostMap() {
  const map = new Map();
  for (const row of DEFAULT_MODEL_COSTS) {
    map.set(row.model, { ...row });
  }
  return map;
}

function resolveModelCostParam(model, modelCostMap) {
  const source = modelCostMap && modelCostMap.size ? modelCostMap : defaultModelCostMap();
  const raw = String(model || '').trim();
  if (raw && source.has(raw)) return normalizeModelCostRow(source.get(raw));

  const targetKey = canonicalModelKey(raw);
  for (const row of source.values()) {
    if (canonicalModelKey(row.model) === targetKey) return normalizeModelCostRow(row);
  }
  if (targetKey.includes('flycart') || targetKey.includes('fc30')) {
    return normalizeModelCostRow(
      source.get('DJI FlyCart 30') || DEFAULT_MODEL_COSTS.find((m) => m.model === 'DJI FlyCart 30')
    );
  }
  if (targetKey.includes('p150') || targetKey.includes('xag')) {
    return normalizeModelCostRow(
      source.get('XAG P150') || DEFAULT_MODEL_COSTS.find((m) => m.model === 'XAG P150')
    );
  }
  if (targetKey.includes('t100')) {
    return normalizeModelCostRow(
      source.get('DJI T100S') || DEFAULT_MODEL_COSTS.find((m) => m.model === 'DJI T100S')
    );
  }
  return normalizeModelCostRow(source.get('DJI T100S') || DEFAULT_MODEL_COSTS[0]);
}

function calcDroneDynamicCost(param, yearSorties = 0) {
  const p = normalizeModelCostRow(param) || DEFAULT_MODEL_COSTS[0];
  const sorties = Math.max(0, Math.round(Number(yearSorties || 0)));
  const depreciation = p.purchase_price / p.amort_years;
  const perTripBattery = (p.battery_price / p.battery_cycles) * p.battery_count;
  const annualFixed = depreciation + p.insurance_year + p.pilot_year;
  const annualBattery = perTripBattery * sorties;
  const annualTotalCost = annualFixed + annualBattery;
  const perTripCost = sorties > 0 ? annualTotalCost / sorties : null;
  const nextSorties = sorties + 1;
  const nextSortieCost = annualFixed / nextSorties + perTripBattery;

  return {
    param: p,
    sorties,
    nextSorties,
    depreciation: Number(depreciation.toFixed(2)),
    perTripBattery: Number(perTripBattery.toFixed(2)),
    insuranceYear: Number(p.insurance_year.toFixed(2)),
    pilotYear: Number(p.pilot_year.toFixed(2)),
    annualFixed: Number(annualFixed.toFixed(2)),
    annualBattery: Number(annualBattery.toFixed(2)),
    annualTotalCost: Number(annualTotalCost.toFixed(2)),
    perTripCost: perTripCost == null ? null : Number(perTripCost.toFixed(2)),
    nextSortieCost: Number(nextSortieCost.toFixed(2)),
  };
}

async function loadModelCostMap(read) {
  const map = defaultModelCostMap();
  try {
    const rows = await read(
      `SELECT model, purchase_price, battery_price, battery_cycles, insurance_year, pilot_year, amort_years, battery_count
       FROM drone_model_cost ORDER BY model`
    );
    for (const row of rows || []) {
      const normalized = normalizeModelCostRow(row);
      if (normalized) map.set(normalized.model, normalized);
    }
  } catch (err) {
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  }
  return map;
}

async function loadYearSortiesByDrone(read, today = dayKey(new Date())) {
  const year = String(today || dayKey(new Date())).slice(0, 4);
  const yearStart = new Date(`${year}-01-01T00:00:00+08:00`);
  const nextYearStart = new Date(`${Number(year) + 1}-01-01T00:00:00+08:00`);
  const rows = await read(
    `SELECT t.drone_id, COUNT(DISTINCT COALESCE(o.extra->>'$.mergedFlightId',t.id)) AS sorties
     FROM delivery_order o
     JOIN task t ON t.id = (
       SELECT completed.id FROM task completed
       WHERE completed.order_id = o.id AND completed.actual_arrive IS NOT NULL
       ORDER BY completed.actual_arrive DESC, completed.id DESC LIMIT 1
     )
     WHERE o.status = 'delivered'
       AND t.actual_arrive >= ? AND t.actual_arrive < ?
       AND t.drone_id IS NOT NULL
     GROUP BY t.drone_id`,
    [yearStart, nextYearStart]
  );
  const map = new Map();
  for (const row of rows || []) {
    if (row.drone_id) map.set(row.drone_id, Number(row.sorties || 0));
  }
  return map;
}

module.exports = {
  DEFAULT_MODEL_COSTS,
  canonicalModelKey,
  normalizeModelCostRow,
  defaultModelCostMap,
  resolveModelCostParam,
  calcDroneDynamicCost,
  loadModelCostMap,
  loadYearSortiesByDrone,
};
