const { query } = require('../db');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');
const { MATCH_FAILED_PREFIX } = require('../../shared/dispatch_stages.mjs');

const log = logger.child({ module: 'simulation-events' });

const { DISTANCE_SCALE } = require('../../shared/pricing.mjs');

const CRUISE_MPS = 11;          // 拟真巡航速度 11 m/s（约 39.6 km/h，符合 10~12 m/s 规范）
const SPEED_MODE_MPS = { eco: 9, standard: CRUISE_MPS, fast: 15 };
const DEFAULT_TIME_SCALE = 1;   // 默认 1x 拟真现实速度
const AUTO_GEN_ORDERS = false;  // 关闭自动生成假订单，仅响应真实下单
const FULL_BATTERY_RANGE_KM = 36; // 适配 8–10km 航距的满电逻辑续航 36km（物理飞行耗电节奏与原 9km 等效）
const BATTERY_PER_M = 100 / (FULL_BATTERY_RANGE_KM * 1000 / DISTANCE_SCALE); // 按物理米计算，与逻辑 36km 等价
// 派单、拼载与放行采用相同的 30% 航程耗电裕量。
const plannedBatteryUse = physicalM => physicalM * BATTERY_PER_M * 1.3;
const LOGICAL_BATTERY_PER_M = 100 / (FULL_BATTERY_RANGE_KM * 1000);
const CHARGE_PCT_PER_S = 1.5;   // 仿真充电：约 33 s 充满（真实 30 min，演示压缩）
const DISPATCH_CONFIG_KEY = 'dispatch.confirmation';

const REFRESH_MS = 3000;
const DISPATCH_MS = 1200;
const MAX_FLYING = 7;   // 同时在飞上限，留出预备运力
const B_CONFIRM_MS = 15000;
const B_MIN_HEALTH = 65;
const NEW_ORDER_MS = 45000;
const CONFLICT_H = 50;
const CONFLICT_V = 30;

const state = {
  importedDroneIds: [],
  timeScale: DEFAULT_TIME_SCALE,
  orderPoolOpen: false,
  autoConfirmOrders: true,      // C 岗订单确认闸门：默认自动确认并撮合，可切手动确认
  defaultDispatchMode: 'confirm_b', // 默认走 D 岗七项出库翻牌板确认 + 右侧放行起飞闭环
  fleetPolicy: {
    autoLowBatteryReturn: true,     // D 岗全局策略：低电量自动返航充电开关
    lowBatteryThresholdPct: 30,     // 低电返航充电阈值（20 / 30 / 40%）
    returnHomeAfterDelivery: false, // 完单策略：false 就地待命 | true 完单自动归巢充电
    cruiseSpeedMode: 'standard',    // 全机队巡航速度档：eco | standard | fast
    manualTakeoffGate: true,        // D 岗人工装卸放行门控：开启后出港与返航需 D 岗下达指令
  },
  dispatchCostModel: null,
  modelCosts: new Map(),
  droneYearSorties: new Map(),
  ports: new Map(),
  drones: new Map(),
  profiles: new Map(),
  reviewingDrones: new Set(),
  orders: [],
  automaticMatchFailures: new WeakMap(),
  faultIncidents: [],
  bConflictNotices: [],
  events: [],
  alerts: [],
  routes: [],
  noflyZones: [
    { id: 'NFZ-01', name: '彭城坝高压线禁飞区', lon: 106.0126, lat: 31.4748, radiusM: 170, active: false },
    { id: 'NFZ-02', name: '学校集市临时禁飞区', lon: 106.0085, lat: 31.4712, radiusM: 140, active: false },
  ],
  nfzVersion: 0,
  weatherMeltdown: { active: false, startedAt: null, reason: '', totalAffected: 0, landBatches: [] },
  loadedAt: 0,
  lastTickAt: 0,
  lastPersistAt: 0,
  lastTelemetryAt: 0,
  lastDispatch: 0,
  lastOrderGen: 0,
  stats: { dispatched: 0, completed: 0, lastElapsedMs: 0, totalMatchMs: 0, matchCount: 0 },
};

function rnd(a, b) { return a + Math.random() * (b - a); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function getFleetCruiseMps() {
  return SPEED_MODE_MPS[state.fleetPolicy?.cruiseSpeedMode] || CRUISE_MPS;
}

function setTimeScale(scale) {
  const n = Number(scale);
  if (![1, 2, 3].includes(n)) throw new AppError('倍速仅支持 1x / 2x / 3x');
  state.timeScale = n;
  return { ok: true, timeScale: state.timeScale, cruiseMps: getFleetCruiseMps() };
}

function dispatchConflict(message) {
  return new AppError(message, 409);
}

function pendingDispatchStage(order) {
  const failure = state.automaticMatchFailures.get(order);
  const mode = order.dispatchMode || state.defaultDispatchMode;
  if (!order.hold && !state.weatherMeltdown.active && failure?.mode === mode) {
    return `${MATCH_FAILED_PREFIX}${failure.reason}`;
  }
  return !order.hold && order.dispatchMode === 'confirm_b' ? '待派给 D 岗' : '待撮合';
}

// ---- 事件：内存 + 落库（回放要用） ----
function logEvent(kind, severity, droneId, payload, taskId = state.drones.get(droneId)?.taskId ?? null) {
  const ev = { ts: new Date(), kind, severity, drone_id: droneId, task_id: taskId, payload };
  state.events.unshift(ev);
  if (state.events.length > 60) state.events.pop();
  query(
    'INSERT INTO event_log (ts,drone_id,task_id,kind,severity,payload) VALUES (?,?,?,?,?,?)',
    [ev.ts, droneId, taskId, kind, severity, JSON.stringify(payload || {})]
  ).catch((err) => log.warn({ err, droneId, kind }, 'simulation event write failed'));
}

function pushAlert(level, kind, title, detail, droneId = null, orderId = null, persistEvent = true) {
  const item = {
    id: 'ALT' + String(Date.now()).slice(-6) + Math.floor(Math.random() * 90 + 10),
    ts: Date.now(),
    level, // 'critical' | 'warn' | 'info'
    kind,
    title,
    detail,
    droneId,
    orderId,
  };
  state.alerts.unshift(item);
  if (state.alerts.length > 30) state.alerts.pop();
  if (persistEvent) {
    logEvent(kind.toLowerCase(), level === 'critical' ? 3 : level === 'warn' ? 2 : 1, droneId, { title, detail, orderId });
  }
  return item;
}

// One dispatch server owns the pool. Multiple orders can arrive in the same millisecond.
let lastOrderNumber = 0;
function nextOrderId() {
  lastOrderNumber = Math.max(Date.now(), lastOrderNumber + 1);
  return 'O' + lastOrderNumber;
}

function addPoolOrders(...orders) {
  state.orders.unshift(...orders);
  // A published ground transfer still needs to be present when the storm clears.
  for (let i = state.orders.length - 1; i >= 0 && state.orders.length > 60; --i) {
    if (['delivered', 'cancelled'].includes(state.orders[i].status)) state.orders.splice(i, 1);
  }
}

// These assigned orders are persisted as held pending rows while flights are suspended.
function weatherHeldIds() {
  return new Set(state.orders.filter(o => o.status === 'weather_postponed' || o.status === 'land_transfer').map(o => o.id));
}

function requireOrderPool() {
  if (!state.orderPoolOpen) throw new AppError('订单池通道未开通，请联系 C 岗在调度终端执行 pool open', 409);
}

module.exports = {
  requireOrderPool,
  weatherHeldIds,
  nextOrderId,
  addPoolOrders,
  DISTANCE_SCALE,
  FULL_BATTERY_RANGE_KM,
  LOGICAL_BATTERY_PER_M,
  CRUISE_MPS,
  SPEED_MODE_MPS,
  DEFAULT_TIME_SCALE,
  AUTO_GEN_ORDERS,
  BATTERY_PER_M,
  plannedBatteryUse,
  CHARGE_PCT_PER_S,
  DISPATCH_CONFIG_KEY,
  REFRESH_MS,
  DISPATCH_MS,
  MAX_FLYING,
  B_CONFIRM_MS,
  B_MIN_HEALTH,
  NEW_ORDER_MS,
  CONFLICT_H,
  CONFLICT_V,
  state,
  rnd,
  pick,
  getFleetCruiseMps,
  setTimeScale,
  dispatchConflict,
  pendingDispatchStage,
  logEvent,
  pushAlert,
};
