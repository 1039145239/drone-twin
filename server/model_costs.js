/**
 * 机型基础成本参数与单机动态成本引擎（独立存储于 drone_model_cost 表）
 * 算法规则：
 *   设备年折旧 = 购机价 ÷ 折旧年限
 *   电池年损耗 = 电池单价 × 配套电池数量 ÷ 折旧年限
 *   单机年固定成本（固定成本账） = 设备年折旧 + 保险 + 维修 + 电池年损耗
 *   单趟核算成本 = 电费 + 飞手 + 装卸 + 电池循环，各项按作业程度在 ¥20~¥40 区间浮动
 *   年度真实亏盈 = 全年单趟净收总额 − 固定成本账（不再单独补年末电池差额）
 */

const { dayKey } = require('./order_reporting');

// 未发生作业时的基准测算参数
const VARIABLE_COST_BREAKDOWN = Object.freeze({
  electricity: 20,
  pilot: 30,
  handling: 30,
  batteryCycle: 20,
  total: 100,
});
const VARIABLE_COST_PER_SORTIE = VARIABLE_COST_BREAKDOWN.total;
const VARIABLE_BATTERY_PER_SORTIE = VARIABLE_COST_BREAKDOWN.batteryCycle;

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
    annual_sorties: 0,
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
    annual_sorties: 0,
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
    annual_sorties: 0,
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
    annual_sorties: Math.max(0, Math.round(Number(row.annual_sorties || 0))),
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

function calcVariableCostByWorkload({ weightKg = 25, km = 1.8, durationMin = 12, model = 'DJI T100S' } = {}) {
  const safeKg = Math.max(0, Number(weightKg || 0));
  const safeKm = Math.max(0, Number(km || 0));
  const safeMin = Math.max(0, Number(durationMin || 0));
  const key = canonicalModelKey(model);
  // 机型作业强度系数：重载/长航程机型略高
  const modelFactor = key.includes('flycart') || key.includes('fc30') ? 0.14 : key.includes('p150') ? 0.08 : 0.04;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  const elecRatio = clamp01(safeKm / 6.5 * 0.55 + safeMin / 32 * 0.45 + modelFactor);
  const pilotRatio = clamp01(safeMin / 30 * 0.65 + safeKm / 7.5 * 0.35 + modelFactor * 0.5);
  const handlingRatio = clamp01(safeKg / 50 * 0.85 + modelFactor);
  const batteryRatio = clamp01(safeKg / 55 * 0.42 + safeKm / 6.0 * 0.36 + safeMin / 32 * 0.22 + modelFactor);

  // 每项按作业工作程度在最低 20 元到 40 元区间浮动
  const electricity = Number((20 + elecRatio * 20).toFixed(1));
  const pilot = Number((20 + pilotRatio * 20).toFixed(1));
  const handling = Number((20 + handlingRatio * 20).toFixed(1));
  const battery = Number((20 + batteryRatio * 20).toFixed(1));

  return {
    electricity,
    pilot,
    handling,
    battery,
    floatingTotal: Number((electricity + pilot + handling + battery).toFixed(1)),
    standardTotal: VARIABLE_COST_PER_SORTIE,
  };
}

function sortieWorkload(weightKg, km, model) {
  const durationMin = Number((km * 3.8 + 4.5).toFixed(1));
  const breakdown = calcVariableCostByWorkload({ weightKg, km, durationMin, model });
  return { durationMin, breakdown };
}

function calcDroneDynamicCost(param, yearSorties = 0) {
  const p = normalizeModelCostRow(param) || DEFAULT_MODEL_COSTS[0];
  const baseSorties = Math.max(0, Math.round(Number(p.annual_sorties || 0)));
  const actualSorties = Math.max(0, Math.round(Number(yearSorties || 0)));
  const sorties = baseSorties + actualSorties;
  const depreciation = p.purchase_price / p.amort_years;
  // 新口径：电池年损耗 = 电池单价 × 电池块数 ÷ 折旧年限（计入固定成本账）
  const annualBattery = (p.battery_price * p.battery_count) / p.amort_years;
  const perTripBattery = (p.battery_price / p.battery_cycles) * p.battery_count;
  const fixedWithoutBattery = depreciation + p.insurance_year + p.pilot_year;
  const annualFixed = fixedWithoutBattery + annualBattery;
  const annualTotalCost = annualFixed;
  const perTripCost = sorties > 0 ? annualTotalCost / sorties : null;
  const nextSorties = sorties + 1;
  const nextSortieCost = annualFixed / nextSorties;

  return {
    param: p,
    baseSorties,
    actualSorties,
    sorties,
    nextSorties,
    depreciation: Number(depreciation.toFixed(2)),
    perTripBattery: Number(perTripBattery.toFixed(2)),
    batteryDiffPerTrip: 0,
    insuranceYear: Number(p.insurance_year.toFixed(2)),
    pilotYear: Number(p.pilot_year.toFixed(2)),
    fixedWithoutBattery: Number(fixedWithoutBattery.toFixed(2)),
    annualFixed: Number(annualFixed.toFixed(2)),
    annualBattery: Number(annualBattery.toFixed(2)),
    annualBatteryDiff: 0,
    annualTotalCost: Number(annualTotalCost.toFixed(2)),
    perTripCost: perTripCost == null ? null : Number(perTripCost.toFixed(2)),
    nextSortieCost: Number(nextSortieCost.toFixed(2)),
    variableCost: VARIABLE_COST_PER_SORTIE,
    variableBattery: VARIABLE_BATTERY_PER_SORTIE,
  };
}

async function loadModelCostMap(read) {
  const map = defaultModelCostMap();
  try {
    let rows;
    try {
      rows = await read(
        `SELECT model, purchase_price, battery_price, battery_cycles, insurance_year, pilot_year, amort_years, battery_count, annual_sorties
         FROM drone_model_cost ORDER BY model`
      );
    } catch (colErr) {
      if (colErr?.code !== 'ER_BAD_FIELD_ERROR') throw colErr;
      rows = await read(
        `SELECT model, purchase_price, battery_price, battery_cycles, insurance_year, pilot_year, amort_years, battery_count
         FROM drone_model_cost ORDER BY model`
      );
    }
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
  sortieWorkload,
  VARIABLE_COST_BREAKDOWN,
  VARIABLE_COST_PER_SORTIE,
  VARIABLE_BATTERY_PER_SORTIE,
  DEFAULT_MODEL_COSTS,
  canonicalModelKey,
  normalizeModelCostRow,
  defaultModelCostMap,
  resolveModelCostParam,
  calcVariableCostByWorkload,
  calcDroneDynamicCost,
  loadModelCostMap,
  loadYearSortiesByDrone,
};
