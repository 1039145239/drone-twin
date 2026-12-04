/**
 * 调度模拟器 v2 —— 状态机驱动
 *
 * 原则：
 *  - 位置不再由随机漫游生成，而是由「订单 → 派单 → 任务」推动
 *  - 没任务的机停在机巢；充电的机在充电；只有 enroute/returning 才移动
 *  - 每次派单写 dispatch_decision（可解释），状态变化写 event_log（可复盘）
 *  - 状态与电量回写 drone 表，前端读到的是同一条链路
 */

const { randomUUID } = require('node:crypto');
const { query, transaction } = require('./db');
const { checkProfileCompleteness, calcCostModel } = require('./analytics');
const { getOrderGroup, parseOrderExtra, summarizeFulfillment, deliveryDueAt } = require('./order_fulfillment');
const { checkBooking, parseRoster, checkRoster, airspacePorts, serviceTypes, checkProfilePermission } = require('./dispatch_policy');
const { orderQuote, allocateSortieRevenue } = require('./order_pricing');
const { deviceModels, profileFieldError, profileNumber, profileNumbers, profileText } = require('../src/droneProfileFields.mjs');

const CRUISE_MPS = 11;          // 拟真巡航速度 11 m/s（约 39.6 km/h，符合 10~12 m/s 规范）
const DEFAULT_TIME_SCALE = 1;   // 默认 1x 拟真现实速度
const AUTO_GEN_ORDERS = false;  // 关闭自动生成假订单，仅响应真实下单
const BATTERY_PER_M = 100 / 9000; // 满电 9000 m 航程（15 min @10m/s）
const CHARGE_PCT_PER_S = 1.5;   // 仿真充电：约 33 s 充满（真实 30 min，演示压缩）
const DISPATCH_CONFIG_KEY = 'dispatch.confirmation';

const REFRESH_MS = 3000;
const DISPATCH_MS = 1200;
const MAX_FLYING = 7;   // 同时在飞上限，留出预备运力
const B_CONFIRM_MS = 15000;
const B_MIN_HEALTH = 65;
const NEW_ORDER_MS = 45000;

const state = {
  timeScale: DEFAULT_TIME_SCALE,
  autoConfirmOrders: true,      // C 岗订单确认闸门：默认自动确认并撮合，可切手动确认
  defaultDispatchMode: 'auto',  // 'auto' 自动飞行 | 'confirm_b' 派给 B 岗确认
  dispatchCostModel: null,
  ports: new Map(),
  drones: new Map(),
  profiles: new Map(),
  reviewingDrones: new Set(),
  orders: [],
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

function setTimeScale(scale) {
  const n = Number(scale);
  if (![1, 2, 3].includes(n)) throw new Error('倍速仅支持 1x / 2x / 3x');
  state.timeScale = n;
  return { ok: true, timeScale: state.timeScale, cruiseMps: CRUISE_MPS };
}

async function setConfirmMode(autoConfirm, defaultDispatchMode) {
  const changes = {};
  if (autoConfirm !== undefined) {
    if (typeof autoConfirm !== 'boolean') throw new Error('订单确认模式应为布尔值');
    changes.autoConfirmOrders = autoConfirm;
  }
  if (defaultDispatchMode !== undefined) {
    if (!['auto', 'confirm_b'].includes(defaultDispatchMode)) throw new Error('未知派单模式');
    changes.defaultDispatchMode = defaultDispatchMode;
  }
  if (Object.keys(changes).length) {
    await query(
      'INSERT INTO config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=JSON_MERGE_PATCH(value, VALUES(value))',
      [DISPATCH_CONFIG_KEY, JSON.stringify(changes)]
    );
    Object.assign(state, changes);
  }
  return {
    ok: true,
    autoConfirmOrders: state.autoConfirmOrders,
    defaultDispatchMode: state.defaultDispatchMode,
  };
}

async function loadDispatchControl() {
  const columns = await query('SHOW COLUMNS FROM delivery_order');
  const existing = new Set(columns.map((row) => row.Field));
  const definitions = {
    confirm_status: "ENUM('unconfirmed','confirmed') NULL",
    dispatch_hold: 'TINYINT(1) NULL',
    dispatch_mode: "ENUM('auto','confirm_b') NULL",
  };
  const missing = Object.entries(definitions)
    .filter(([name]) => !existing.has(name))
    .map(([name, definition]) => `ADD COLUMN ${name} ${definition}`);
  if (missing.length) await query(`ALTER TABLE delivery_order ${missing.join(', ')}`);

  const [row] = await query('SELECT value FROM config WHERE `key`=?', [DISPATCH_CONFIG_KEY]);
  const config = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
  if (typeof config?.autoConfirmOrders === 'boolean') state.autoConfirmOrders = config.autoConfirmOrders;
  if (['auto', 'confirm_b'].includes(config?.defaultDispatchMode)) state.defaultDispatchMode = config.defaultDispatchMode;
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

function pointSegDistM(plat, plon, la1, lo1, la2, lo2) {
  const cosLat = Math.cos(((la1 + la2) * 0.5 * Math.PI) / 180);
  const kx = 111320 * cosLat;
  const ky = 110574;
  const px = (plon - lo1) * kx, py = (plat - la1) * ky;
  const dx = (lo2 - lo1) * kx, dy = (la2 - la1) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-6 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
  return Math.hypot(px - dx * t, py - dy * t);
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y;
    const xj = pts[j].x, yj = pts[j].y;
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function orient2D(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment2D(ax, ay, bx, by, px, py) {
  return px >= Math.min(ax, bx) - 1e-6 && px <= Math.max(ax, bx) + 1e-6
    && py >= Math.min(ay, by) - 1e-6 && py <= Math.max(ay, by) + 1e-6;
}

function segmentsIntersect2D(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orient2D(ax, ay, bx, by, cx, cy);
  const o2 = orient2D(ax, ay, bx, by, dx, dy);
  const o3 = orient2D(cx, cy, dx, dy, ax, ay);
  const o4 = orient2D(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  if (Math.abs(o1) < 1e-6 && onSegment2D(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(o2) < 1e-6 && onSegment2D(ax, ay, bx, by, dx, dy)) return true;
  if (Math.abs(o3) < 1e-6 && onSegment2D(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(o4) < 1e-6 && onSegment2D(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

function segmentHitsPolygon(z, la1, lo1, la2, lo2) {
  const refLat = Number(z.lat ?? la1);
  const refLon = Number(z.lon ?? lo1);
  const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
  const ky = 110574;
  const pts = z.polygon.map((p) => ({ x: (Number(p.lon) - refLon) * kx, y: (Number(p.lat) - refLat) * ky }));
  const ax = (lo1 - refLon) * kx, ay = (la1 - refLat) * ky;
  const bx = (lo2 - refLon) * kx, by = (la2 - refLat) * ky;
  if (pointInPolygon(ax, ay, pts) || pointInPolygon(bx, by, pts)) return true;
  if (Math.hypot(bx - ax, by - ay) < 1e-4) return false;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i], p2 = pts[(i + 1) % pts.length];
    if (segmentsIntersect2D(ax, ay, bx, by, p1.x, p1.y, p2.x, p2.y)) return true;
  }
  return false;
}

function polygonMetrics(polygon) {
  const lon = polygon.reduce((s, p) => s + p.lon, 0) / polygon.length;
  const lat = polygon.reduce((s, p) => s + p.lat, 0) / polygon.length;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110574;
  let area2 = 0;
  let maxR = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p1 = polygon[i], p2 = polygon[(i + 1) % polygon.length];
    const x1 = (p1.lon - lon) * kx, y1 = (p1.lat - lat) * ky;
    const x2 = (p2.lon - lon) * kx, y2 = (p2.lat - lat) * ky;
    area2 += x1 * y2 - x2 * y1;
    maxR = Math.max(maxR, Math.hypot(x1, y1));
  }
  return { lon, lat, radiusM: Math.max(30, Math.round(maxR)), areaSqM: Math.round(Math.abs(area2) * 0.5) };
}

function segmentHitsActiveNoFly(la1, lo1, la2, lo2, ignoreZoneId = null) {
  for (const z of state.noflyZones) {
    if (!z.active || (ignoreZoneId && z.id === ignoreZoneId)) continue;
    if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
      if (segmentHitsPolygon(z, la1, lo1, la2, lo2)) return z;
      continue;
    }
    if (pointSegDistM(z.lat, z.lon, la1, lo1, la2, lo2) <= z.radiusM) return z;
  }
  return null;
}

function pointInActiveNoFly(lat, lon) {
  return segmentHitsActiveNoFly(lat, lon, lat, lon);
}

/**
 * 为自动飞行规划绕飞活跃禁飞区（圆形与任意多边形）的最短无碰撞航点列。
 * - 若起点（非中途迫切逃逸场景）或终点本身落入禁飞区，则返回 blocked=true。
 * - 若直线无遮挡则直接返回 2 点直飞；若被遮挡则在各禁飞区外扩包络顶点上构建可见图并求最短路。
 */
function planSafePath(fromPt, toPt, opts = {}) {
  const start = { lon: Number(fromPt.lon), lat: Number(fromPt.lat) };
  const end = { lon: Number(toPt.lon), lat: Number(toPt.lat) };
  const allowStartInside = Boolean(opts.allowStartInside);
  const directDist = haversine(start.lat, start.lon, end.lat, end.lon);

  const hitEnd = pointInActiveNoFly(end.lat, end.lon);
  if (hitEnd) {
    return { ok: false, blocked: true, zone: hitEnd, path: [start, end], distM: directDist, detoured: false };
  }

  const hitStart = pointInActiveNoFly(start.lat, start.lon);
  if (hitStart && !allowStartInside) {
    return { ok: false, blocked: true, zone: hitStart, path: [start, end], distM: directDist, detoured: false };
  }

  if (directDist < 1 || !segmentHitsActiveNoFly(start.lat, start.lon, end.lat, end.lon)) {
    return { ok: true, blocked: false, zone: null, path: [start, end], distM: directDist, detoured: false };
  }

  const refLat = (start.lat + end.lat) * 0.5;
  const kx = 111320 * Math.max(0.2, Math.cos((refLat * Math.PI) / 180));
  const ky = 110574;
  const toXY = (p) => ({ x: (p.lon - start.lon) * kx, y: (p.lat - start.lat) * ky });
  const toGeo = (x, y) => ({ lon: start.lon + x / kx, lat: start.lat + y / ky });

  const MARGIN_M = 34;
  const candidates = [];
  const pushSafe = (pt) => {
    if (!pointInActiveNoFly(pt.lat, pt.lon)) candidates.push(pt);
  };

  for (const z of state.noflyZones) {
    if (!z.active) continue;
    if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
      const pts = z.polygon.map((p) => toXY(p));
      const n = pts.length;
      for (let i = 0; i < n; i++) {
        const prev = pts[(i - 1 + n) % n];
        const cur = pts[i];
        const next = pts[(i + 1) % n];
        const e1x = cur.x - prev.x, e1y = cur.y - prev.y;
        const l1 = Math.hypot(e1x, e1y) || 1;
        const e2x = next.x - cur.x, e2y = next.y - cur.y;
        const l2 = Math.hypot(e2x, e2y) || 1;
        // 取两条邻边的法向与角平分线，再通过点内检测自动纠正外指方向
        let n1x = e1y / l1, n1y = -e1x / l1;
        const probe1 = toGeo(cur.x + n1x * 2.5, cur.y + n1y * 2.5);
        if (pointInPolygon(z.polygon, probe1.lat, probe1.lon)) {
          n1x = -n1x; n1y = -n1y;
        }
        let n2x = e2y / l2, n2y = -e2x / l2;
        const probe2 = toGeo(cur.x + n2x * 2.5, cur.y + n2y * 2.5);
        if (pointInPolygon(z.polygon, probe2.lat, probe2.lon)) {
          n2x = -n2x; n2y = -n2y;
        }
        let bx = n1x + n2x, by = n1y + n2y;
        const bl = Math.hypot(bx, by);
        if (bl < 0.15) {
          bx = n1x; by = n1y;
        } else {
          bx /= bl; by /= bl;
        }
        const probeB = toGeo(cur.x + bx * 2.5, cur.y + by * 2.5);
        if (pointInPolygon(z.polygon, probeB.lat, probeB.lon)) {
          bx = -bx; by = -by;
        }
        pushSafe(toGeo(cur.x + bx * MARGIN_M, cur.y + by * MARGIN_M));
        if (n1x * n2x + n1y * n2y < 0.25) {
          pushSafe(toGeo(cur.x + n1x * MARGIN_M, cur.y + n1y * MARGIN_M));
          pushSafe(toGeo(cur.x + n2x * MARGIN_M, cur.y + n2y * MARGIN_M));
        }
      }
    } else {
      const c = toXY(z);
      const r = (Number(z.radiusM) || 150) + MARGIN_M;
      const steps = 12;
      for (let i = 0; i < steps; i++) {
        const ang = (i / steps) * Math.PI * 2;
        pushSafe(toGeo(c.x + Math.cos(ang) * r, c.y + Math.sin(ang) * r));
      }
    }
  }

  const nodes = [start, ...candidates, end];
  const V = nodes.length;
  const dist = new Float64Array(V).fill(Infinity);
  const prev = new Int32Array(V).fill(-1);
  const visited = new Uint8Array(V);
  dist[0] = 0;

  for (let iter = 0; iter < V; iter++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < V; i++) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u === -1 || u === V - 1) break;
    visited[u] = 1;

    const nu = nodes[u];
    const ignoreId = (u === 0 && hitStart) ? hitStart.id : null;
    for (let v = 1; v < V; v++) {
      if (visited[v] || v === u) continue;
      if (u === 0 && hitStart && v === V - 1) continue; // 必须先逃离起点所在禁飞区
      const nv = nodes[v];
      if (segmentHitsActiveNoFly(nu.lat, nu.lon, nv.lat, nv.lon, ignoreId)) continue;
      const w = haversine(nu.lat, nu.lon, nv.lat, nv.lon);
      if (dist[u] + w < dist[v]) {
        dist[v] = dist[u] + w;
        prev[v] = u;
      }
    }
  }

  if (!Number.isFinite(dist[V - 1])) {
    return { ok: false, blocked: false, zone: null, path: [start, end], distM: directDist, detoured: false };
  }

  const rawPath = [];
  for (let cur = V - 1; cur !== -1; cur = prev[cur]) {
    rawPath.push(nodes[cur]);
  }
  rawPath.reverse();

  // 路径抽稀：能直连且不穿透禁飞区的中间点直接跳过
  const path = [rawPath[0]];
  let anchorIdx = 0;
  while (anchorIdx < rawPath.length - 1) {
    let nextIdx = anchorIdx + 1;
    for (let k = rawPath.length - 1; k > anchorIdx + 1; k--) {
      const ignoreId = (anchorIdx === 0 && hitStart) ? hitStart.id : null;
      if (!segmentHitsActiveNoFly(rawPath[anchorIdx].lat, rawPath[anchorIdx].lon, rawPath[k].lat, rawPath[k].lon, ignoreId)) {
        nextIdx = k;
        break;
      }
    }
    path.push(rawPath[nextIdx]);
    anchorIdx = nextIdx;
  }

  let totalDist = 0;
  for (let i = 1; i < path.length; i++) {
    totalDist += haversine(path[i - 1].lat, path[i - 1].lon, path[i].lat, path[i].lon);
  }
  return {
    ok: true,
    blocked: false,
    zone: null,
    path,
    distM: totalDist,
    detoured: path.length > 2,
  };
}

function rnd(a, b) { return a + Math.random() * (b - a); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function haversine(la1, lo1, la2, lo2) {
  const R = 6371000, p = Math.PI / 180;
  const dLa = (la2 - la1) * p, dLo = (lo2 - lo1) * p;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * p) * Math.cos(la2 * p) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function bearing(la1, lo1, la2, lo2) {
  const p = Math.PI / 180;
  const y = Math.sin((lo2 - lo1) * p) * Math.cos(la2 * p);
  const x = Math.cos(la1 * p) * Math.sin(la2 * p) - Math.sin(la1 * p) * Math.cos(la2 * p) * Math.cos((lo2 - lo1) * p);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// ---------------- 载入 ----------------
async function ensureProfileTable() {
  await query(`CREATE TABLE IF NOT EXISTS drone_profile (
    drone_id VARCHAR(16) PRIMARY KEY,
    model VARCHAR(32) NOT NULL DEFAULT 'DJI T100S',
    max_payload_kg DECIMAL(5,1) NOT NULL DEFAULT 50.0,
    age_years DECIMAL(4,1) NOT NULL DEFAULT 1.2,
    weekly_slots VARCHAR(48) NOT NULL DEFAULT '周一至周日全天',
    ops_days INT NOT NULL DEFAULT 128,
    battery_cycles INT NOT NULL DEFAULT 86,
    insurance_expiry VARCHAR(16) NOT NULL DEFAULT '2027-06-30',
    last_maint VARCHAR(16) NOT NULL DEFAULT '2026-11-18',
    health_score DECIMAL(4,1) NOT NULL DEFAULT 94.5,
    loss_score DECIMAL(4,1) NOT NULL DEFAULT 8.0,
    ops_score DECIMAL(4,1) NOT NULL DEFAULT 93.0,
    review_status VARCHAR(16) NOT NULL DEFAULT 'approved',
    reject_reason VARCHAR(120) DEFAULT '',
    airspace_zone VARCHAR(32) NOT NULL DEFAULT '全区适飞走廊',
    radius_km DECIMAL(4,1) NOT NULL DEFAULT 3.5,
    unit_cost DECIMAL(6,1) NOT NULL DEFAULT 22.0,
    service_types VARCHAR(32) NOT NULL DEFAULT 'lift,spray,spread',
    pilot_name VARCHAR(32) NOT NULL DEFAULT '',
    pilot_phone VARCHAR(24) NOT NULL DEFAULT '',
    home_port VARCHAR(16) NOT NULL DEFAULT 'P04',
    preferred_routes VARCHAR(96) NOT NULL DEFAULT '全区骨干航线',
    source VARCHAR(24) NOT NULL DEFAULT 'seed'
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const cols = await query('SHOW COLUMNS FROM drone_profile').catch(() => []);
  const have = new Set(cols.map((c) => c.Field));
  const alters = [
    ['pilot_name', "ALTER TABLE drone_profile ADD COLUMN pilot_name VARCHAR(32) NOT NULL DEFAULT ''"],
    ['pilot_phone', "ALTER TABLE drone_profile ADD COLUMN pilot_phone VARCHAR(24) NOT NULL DEFAULT ''"],
    ['home_port', "ALTER TABLE drone_profile ADD COLUMN home_port VARCHAR(16) NOT NULL DEFAULT 'P04'"],
    ['preferred_routes', "ALTER TABLE drone_profile ADD COLUMN preferred_routes VARCHAR(96) NOT NULL DEFAULT '全区骨干航线'"],
    ['source', "ALTER TABLE drone_profile ADD COLUMN source VARCHAR(24) NOT NULL DEFAULT 'seed'"],
  ];
  for (const [col, sql] of alters) {
    if (!have.has(col)) await query(sql).catch(() => {});
  }
}

let profileInitDone = false;

async function readDispatchCostModel(read = query, lock = false) {
  const [param] = await read(`SELECT * FROM cost_param ORDER BY id LIMIT 1${lock ? ' FOR SHARE' : ''}`);
  return param ? calcCostModel(param) : null;
}

async function refreshDispatchCostModel() {
  state.dispatchCostModel = await readDispatchCostModel();
}

async function loadStatic() {
  if (!profileInitDone) {
    try { await ensureProfileTable(); profileInitDone = true; } catch {}
  }

  await refreshDispatchCostModel();
  const ports = await query('SELECT id,name,lon,lat,alt_m,role FROM vertiport');
  state.ports.clear();
  for (const p of ports) {
    state.ports.set(p.id, { id: p.id, name: p.name, lon: Number(p.lon), lat: Number(p.lat), role: p.role });
  }

  const profilesAtRead = new Map(state.profiles);
  const rows = await query('SELECT id,model,status,battery_pct,home_vertiport,total_flights,extra FROM drone');
  const profRows = await query('SELECT * FROM drone_profile');
  const profById = new Map(profRows.map((x) => [x.drone_id, x]));
  const seen = new Set();
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    seen.add(r.id);
    const home = state.ports.get(profById.get(r.id)?.home_port) || state.ports.get(r.home_vertiport) || state.ports.values().next().value;

    // 读取或补齐 A 岗设备全生命周期档案
    let pr = profById.get(r.id);
    if (!pr) {
      const isHeavy = idx < 8;
      const def = {
        drone_id: r.id,
        model: isHeavy ? 'DJI T100S' : 'DJI FlyCart 30',
        max_payload_kg: isHeavy ? 50.0 : 30.0,
        age_years: Number((0.6 + (idx % 4) * 0.4).toFixed(1)),
        weekly_slots: '周一至周日 07:00-19:00',
        ops_days: 64 + idx * 11,
        battery_cycles: 42 + idx * 9,
        insurance_expiry: '2027-06-30',
        last_maint: '2026-11-20',
        health_score: Number((96 - (idx % 5) * 2.1).toFixed(1)),
        loss_score: Number((4.5 + (idx % 5) * 1.8).toFixed(1)),
        ops_score: Number((95 - (idx % 4) * 1.9).toFixed(1)),
        review_status: 'approved',
        reject_reason: '',
        airspace_zone: '全区适飞走廊',
        radius_km: isHeavy ? 3.8 : 3.2,
        unit_cost: isHeavy ? 24.0 : 18.0,
        service_types: isHeavy ? 'lift,spray,spread' : 'lift',
        pilot_name: `彭城坝飞手${String(idx + 1).padStart(2, '0')}`,
        pilot_phone: `138****${String(8101 + idx).padStart(4, '0')}`,
        home_port: r.home_vertiport || home?.id || 'P04',
        preferred_routes: `${r.home_vertiport || 'P04'} ↔ 全区骨干航线`,
        source: 'seed',
      };
      try {
        await query(
          `INSERT IGNORE INTO drone_profile
           (drone_id,model,max_payload_kg,age_years,weekly_slots,ops_days,battery_cycles,insurance_expiry,last_maint,health_score,loss_score,ops_score,review_status,reject_reason,airspace_zone,radius_km,unit_cost,service_types,pilot_name,pilot_phone,home_port,preferred_routes,source)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          Object.values(def)
        );
      } catch {}
      pr = def;
    } else if (!pr.pilot_name && pr.source !== 'a_manual' && pr.source !== 'miniapp_pilot') {
      const pilotName = `彭城坝飞手${String(idx + 1).padStart(2, '0')}`;
      const pilotPhone = `138****${String(8101 + idx).padStart(4, '0')}`;
      const homePort = pr.home_port || r.home_vertiport || home?.id || 'P04';
      const prefRoutes = pr.preferred_routes || `${homePort} ↔ 全区骨干航线`;
      pr.pilot_name = pilotName;
      pr.pilot_phone = pilotPhone;
      pr.home_port = homePort;
      pr.preferred_routes = prefRoutes;
      query('UPDATE drone_profile SET pilot_name=?, pilot_phone=?, home_port=?, preferred_routes=? WHERE drone_id=?', [
        pilotName, pilotPhone, homePort, prefRoutes, r.id,
      ]).catch(() => {});
    }

    const current = state.profiles.get(r.id);
    const previous = profilesAtRead.get(r.id);
    if (current && current !== previous && state.drones.has(r.id)) continue;
    state.profiles.set(r.id, {
      droneId: r.id,
      model: pr.model,
      maxPayloadKg: Number(pr.max_payload_kg),
      ageYears: Number(pr.age_years),
      weeklySlots: pr.weekly_slots,
      opsDays: Number(pr.ops_days),
      batteryCycles: Number(pr.battery_cycles),
      insuranceExpiry: pr.insurance_expiry,
      lastMaint: pr.last_maint,
      healthScore: Number(pr.health_score),
      lossScore: Number(pr.loss_score),
      opsScore: Number(pr.ops_score),
      reviewStatus: ['approved', 'rejected'].includes(pr.review_status) ? pr.review_status : 'pending',
      rejectReason: pr.reject_reason || '',
      airspaceZone: pr.airspace_zone ?? '',
      radiusKm: Number(pr.radius_km || 3.5),
      unitCost: Number(pr.unit_cost || 22),
      serviceTypes: pr.service_types ?? '',
      pilotName: pr.pilot_name || '',
      pilotPhone: pr.pilot_phone || '',
      homePort: pr.home_port || r.home_vertiport || home?.id || 'P04',
      preferredRoutes: pr.preferred_routes ?? '全区骨干航线',
      source: pr.source || 'seed',
      totalFlights: Number(r.total_flights || 0),
    });

    const existing = state.drones.get(r.id);
    if (existing) {
      existing.home = home;
      existing.model = pr.model;
      continue;
    }
    const mileage = parseOrderExtra(r.extra);
    state.drones.set(r.id, {
      id: r.id,
      model: pr.model,
      home,
      phase: ['charging', 'fault'].includes(r.status) ? r.status : 'idle',
      battery: Number(r.battery_pct),
      lon: home.lon,
      lat: home.lat,
      alt: 0,
      heading: 0,
      prog: 0,
      timer: 0,
      from: null,
      to: null,
      legM: 0,
      cumDistM: Math.max(0, Number(mileage.cumDistM) || 0),
      persistedMileage: Math.max(0, Number(mileage.cumDistM) || 0),
      mileageSince: mileage.mileageSince ?? null,
      payloadLoaded: false,
      hatchLocked: true,
      offRoute: false,
      manualHolder: null,
      taskId: null,
      orderId: null,
      dirty: true,
    });
  }
  for (const id of [...state.drones.keys()]) {
    if (!seen.has(id) && profilesAtRead.has(id)) {
      state.drones.delete(id);
      state.profiles.delete(id);
    }
  }
  // 把库里未完成的订单载入内存（含 pending / assigned / in_flight），孤立单自动复位重派
  try {
    const open = await query(
      `SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.priority, o.extra, o.created_at, o.deadline,
              o.confirm_status, o.dispatch_hold, o.dispatch_mode, p.status AS payment_status
       FROM delivery_order o LEFT JOIN miniapp_payment p ON p.order_id=SUBSTRING_INDEX(o.id,'-',1)
       WHERE o.status IN ('pending','assigned','in_flight') ORDER BY o.created_at DESC`
    );
    for (const o of open) {
      if (state.orders.some((order) => order.id === o.id)) continue;
      const confirmStatus = o.confirm_status ?? (o.status === 'pending' ? 'unconfirmed' : 'confirmed');
      const hold = confirmStatus === 'unconfirmed' || Boolean(o.dispatch_hold);
      const dispatchMode = o.dispatch_mode ?? 'confirm_b';
      if (o.status !== 'pending') {
        const result = await query(
          "UPDATE delivery_order SET status='pending', confirm_status=?, dispatch_hold=?, dispatch_mode=? WHERE id=? AND status=?",
          [confirmStatus, Number(hold), dispatchMode, o.id, o.status]
        );
        if (!result.affectedRows) continue;
      }
      let extra = parseOrderExtra(o.extra);
      if (extra.splitGroupId && extra.sortieAmount == null) {
        const siblings = await getOrderGroup(query, o.id);
        const group = summarizeFulfillment(siblings);
        if (siblings.length === group.sortieCount && group.sortieCount > 1) {
          siblings.sort((a, b) => Number(a.extra.splitIdx ?? 1) - Number(b.extra.splitIdx ?? 1) || a.id.localeCompare(b.id));
          const groupQuote = orderQuote(siblings[0], state.ports);
          const shares = allocateSortieRevenue(groupQuote, siblings.map((sibling) => Number(sibling.weight_kg)));
          const index = siblings.findIndex((sibling) => sibling.id === o.id);
          if (shares && index !== -1) extra = { ...extra, groupQuote, sortieAmount: shares[index], groupMinSortieAmount: Math.min(...shares) };
        }
      }
      state.orders.push({
        id: o.id,
        from_port: o.from_port,
        to_port: o.to_port,
        weight_kg: Number(o.weight_kg),
        status: 'pending',
        priority: o.priority,
        created_at: o.created_at,
        deadline: o.deadline,
        paymentStatus: o.payment_status ?? 'unpaid',
        extra,
        confirmStatus,
        dispatchMode,
        hold,
      });
    }
  } catch (e) {
    /* ignore */
  }
  state.loadedAt = Date.now();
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

function scoreCandidates(order, { costModel = state.dispatchCostModel, reservedDroneId = null, mode = order.dispatchMode } = {}) {
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  if (!from || !to) return [];

  const deliveryPlan = planSafePath(from, to, { allowStartInside: false });
  const legDist = deliveryPlan.ok ? deliveryPlan.distM : haversine(from.lat, from.lon, to.lat, to.lon);
  const weightKg = Number(order.weight_kg || 20);
  const split = Boolean(order.extra?.splitGroupId);
  const estRevenue = split ? order.extra.sortieAmount ?? null : orderQuote(order, state.ports);
  const minGroupRevenue = split ? order.extra.groupMinSortieAmount ?? null : estRevenue;
  const unitCost = costModel?.perTripCost ?? null;
  const hasCost = Number.isFinite(unitCost) && unitCost >= 0;
  const hasQuote = Number.isFinite(estRevenue) && Number.isFinite(minGroupRevenue);
  const estMargin = hasQuote && hasCost ? Number((estRevenue - unitCost).toFixed(2)) : null;
  const g5Ok = estMargin != null && estMargin >= 0 && minGroupRevenue >= unitCost;
  const now = Date.now();
  const cands = [];

  for (const d of state.drones.values()) {
    const prof = state.profiles.get(d.id) || {
      maxPayloadKg: 50,
      reviewStatus: '',
      radiusKm: 3.5,
      batteryCycles: 80,
    };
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
    else if (!hasCost) reject = 'A岗成本模型未就绪';
    else if (!hasQuote) reject = '缺少整单报价或架次分摊';
    else if (!g5Ok) reject = estMargin < 0 ? '综合毛利不达标' : '同组有架次毛利不达标';

    const rawScore =
      0.50 * (1 - Math.min(1, distFrom / maxRadiusM)) +
      0.30 * (d.battery / 100) +
      0.20 * (1 - Math.min(1, need / 60));
    const score = reject ? 0 : Math.max(0.01, rawScore - agedPenalty);

    cands.push({
      drone: d.id,
      model: prof.model,
      max_kg: prof.maxPayloadKg,
      radius_km: prof.radiusKm,
      unit_cost: unitCost,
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
      reject,
      gates: {
        radius: { ok: g1Ok, label: '作业半径', detail: `${(maxEndpointDist / 1000).toFixed(2)}/${prof.radiusKm}km` },
        payload: { ok: g2Ok, label: '机型载荷', detail: `${weightKg}/${prof.maxPayloadKg}kg` },
        battery: { ok: g3Ok, label: '电池电量', detail: `${Math.round(d.battery)}% (需${Math.round(minNeed)}%)` },
        schedule: { ok: g4Ok, label: '档期冲突', detail: scheduleReason },
        cost: { ok: g5Ok, label: '综合成本', detail: hasCost && hasQuote
          ? `${split ? '架次分摊' : '订单报价'} ¥${estRevenue.toFixed(2)} · A岗单次成本 ¥${unitCost.toFixed(1)} · 毛利 ¥${estMargin.toFixed(2)}${estMargin >= 0 && !g5Ok ? ' · 同组存在亏损架次' : ''}`
          : hasCost ? '缺少整单报价或架次分摊' : 'A岗成本模型未就绪' },
      },
    });
  }
  cands.sort((a, b) => b.score - a.score);
  return cands;
}

async function assign(d, order, elapsed, mode = 'auto', { queueGroup = false } = {}) {
  if (!d) throw new Error('指定机体不存在');
  if (d.manual || d.phase === 'manual') {
    throw new Error(`互斥锁保护：${d.id} 正由 B岗人工驾驶中，平台不可抢控`);
  }
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw new Error('订单尚未确认');
  if (d.phase !== 'idle' || d._assigning) throw new Error('指定机体当前不可派单');
  if (!['auto', 'confirm_b'].includes(mode)) throw new Error('未知派单模式');
  const from = state.ports.get(order.from_port);
  const to = state.ports.get(order.to_port);
  if (!from || !to) throw new Error('起终点不存在: ' + order.from_port);

  const taskId = 'T' + randomUUID().replaceAll('-', '').slice(0, 22);
  const approachNeeded = d.home.id !== order.from_port && order.from_port !== order.to_port;
  const legEstimateM =
    (approachNeeded ? haversine(d.home.lat, d.home.lon, from.lat, from.lon) : 0) +
    haversine(from.lat, from.lon, to.lat, to.lon);
  const flightMs = Math.max(15000, Math.round(
    (legEstimateM / CRUISE_MPS + (approachNeeded ? 60 : 30)) / (state.timeScale || 1) * 1000
  ));
  const confirmationMs = mode === 'confirm_b' ? B_CONFIRM_MS : 0;

  let chosen;
  let reason;
  let plannedArrival;
  let queuedIds = [];
  order._assigning = true;
  d._assigning = true;
  try {
    await order._insertPromise;
    await transaction(async (tx) => {
      const costModel = await readDispatchCostModel(tx, true);
      const candidates = scoreCandidates(order, { costModel, reservedDroneId: d.id, mode });
      chosen = candidates.find((item) => item.drone === d.id);
      if (!chosen || chosen.reject) throw dispatchConflict(chosen?.reject || '当前机体未通过五约束');
      if (order.extra?.paymentRequired) {
        const [payment] = await tx("SELECT id FROM miniapp_payment WHERE order_id=? AND status='succeeded'", [order.id.split('-')[0]]);
        if (!payment) throw dispatchConflict('订单尚未支付，不能派单');
      }
      if (queueGroup && order.extra?.splitGroupId) {
        const ids = await pendingSortieIds(tx, order, true);
        queuedIds = ids.filter((id) => id !== order.id);
        await writeQueuedSorties(tx, queuedIds, mode);
      }
      reason = `距离 ${chosen.dist_m} m，电量 ${chosen.battery}%，预计耗电 ${chosen.need_pct}%${chosen.is_aged ? '（老年机）' : ''}`;
      const updated = await tx(
        `UPDATE delivery_order SET status='assigned', dispatch_hold=0, dispatch_mode=?
         WHERE id=? AND status='pending' AND confirm_status='confirmed'`,
        [mode, order.id]
      );
      if (!updated.affectedRows) throw dispatchConflict('订单状态已变化，当前不可派单');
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
      await tx('UPDATE drone SET status=?, current_task_id=? WHERE id=?', [mode === 'confirm_b' ? 'idle' : 'loading', taskId, d.id]);
      const latest = scoreCandidates(order, { costModel, reservedDroneId: d.id, mode }).find((item) => item.drone === d.id);
      if (!latest || latest.reject || order.status !== 'pending') throw dispatchConflict(latest?.reject || '派单期间订单状态变化，请重新校核');
    });
  } finally {
    delete order._assigning;
    delete d._assigning;
  }

  order.hold = false;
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

  return { taskId, drone: d.id, order: order.id, mode, queuedCount: queuedIds.length };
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
  if (!['B', 'C'].includes(actor)) throw new Error('未知放行岗位');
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

async function autoSplitIfOverweight(order) {
  if (order.extra?.splitGroupId || order._splitting) return;
  const maxCap = Math.max(
    30,
    ...[...state.profiles.values()]
      .filter((p) => p.reviewStatus === 'approved')
      .map((p) => Number(p.maxPayloadKg) || 30)
  );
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
}

async function tryDispatch() {
  if (state.weatherMeltdown.active) return;
  const now = Date.now();
  if (now - state.lastDispatch < DISPATCH_MS) return;
  state.lastDispatch = now;

  const flying = [...state.drones.values()].filter(
    (d) => d.phase === 'enroute' || d.phase === 'returning' || d.phase === 'loading' || d.phase === 'takeoff' || d.phase === 'awaiting_b'
  ).length;
  if (flying >= MAX_FLYING) return; // 留出预备队，别把机队一次打光

  const pending = state.orders.filter((o) => o.status === 'pending' && !o.hold
    && o.confirmStatus === 'confirmed' && !requiresPayment(o) && !o._assigning && !o._updatingControl && !o._splitting);
  if (!pending.length) return;

  for (const order of pending) {
    if (checkBooking(order, now, 0)) continue;
    await autoSplitIfOverweight(order);
    if (order.status !== 'pending' || order.hold || order._assigning || order._updatingControl || order._splitting) continue;
    const t0 = Date.now();
    const mode = order.dispatchMode || state.defaultDispatchMode;
    const cands = scoreCandidates(order, { mode });
    const elapsed = Date.now() - t0;
    const best = cands.find((c) => !c.reject);
    if (!best) continue;

    try {
      await assign(state.drones.get(best.drone), order, elapsed, mode);
      return;
    } catch (e) {
      console.error('[sim] 派单落库失败', e.message);
    }
  }
}

function dispatchConflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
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
  } finally {
    delete order._updatingControl;
  }
}

async function pendingSortieIds(tx, order, confirmAll) {
  const members = await getOrderGroup(tx, order.id, { lock: true });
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
      releasedIds = await transaction(async (tx) => {
        const ids = await pendingSortieIds(tx, order, confirmAll);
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
    console.error('[sim] 订单落库失败', e.message);
  });
  return order;
}

async function confirmOrder(orderId, action = 'match', droneId = null, previewMode) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (!['match', 'to_b', 'auto_dispatch'].includes(action)) throw new Error('未知订单确认方式');
  if (action !== 'match' && requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能派单');
  const mode = action === 'to_b' ? 'confirm_b' : action === 'auto_dispatch' ? 'auto' : order.dispatchMode;
  await updatePendingControl(order, { confirmStatus: 'confirmed', hold: true, dispatchMode: mode });
  if (!requiresPayment(order)) await autoSplitIfOverweight(order);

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
  if (state.weatherMeltdown.active) throw new Error('当前处于气象熔断状态，请先解除熔断');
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
  const { cancelledIds, refund } = await transaction(async (tx) => {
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
  return { order, candidates: scoreCandidates(order, { mode }) };
}

async function dispatchManual(orderId, droneId, mode = 'auto') {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw dispatchConflict('请先人工确认订单');
  if (requiresPayment(order)) throw dispatchConflict('订单尚未支付，不能派单');
  const cands = scoreCandidates(order, { mode });
  const best = droneId ? cands.find((c) => c.drone === droneId) : cands.find((c) => !c.reject);
  if (!best) throw dispatchConflict('没有通过五约束的可用运力');
  if (best.reject) throw dispatchConflict(`${best.drone} 不可派：${best.reject}`);
  const d = state.drones.get(best.drone);
  return assign(d, order, Math.max(1, state.stats.lastElapsedMs), mode, { queueGroup: mode === 'confirm_b' });
}

function smoothstep01(x) {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

function slewAngleDeg(cur, target, maxStepDeg) {
  const curNorm = ((cur % 360) + 360) % 360;
  const tgtNorm = ((target % 360) + 360) % 360;
  const diff = ((tgtNorm - curNorm + 540) % 360) - 180;
  if (Math.abs(diff) <= maxStepDeg) return tgtNorm;
  return (((curNorm + Math.sign(diff) * maxStepDeg) % 360) + 360) % 360;
}

function clearManualNfzState(d) {
  d.offRoute = false;
  d.nfzZone = null;
  d._lastManualNfzId = null;
}

function setupLeg(d, fromPt, toPt, altEnd = 20, opts = {}) {
  const plan = planSafePath(fromPt, toPt, { allowStartInside: opts.allowStartInside !== false });
  const waypoints = (plan.ok && Array.isArray(plan.path) && plan.path.length >= 2)
    ? plan.path
    : [{ lon: fromPt.lon, lat: fromPt.lat }, { lon: toPt.lon, lat: toPt.lat }];
  const wpCum = [0];
  let totalM = 0;
  for (let i = 1; i < waypoints.length; i++) {
    totalM += haversine(waypoints[i - 1].lat, waypoints[i - 1].lon, waypoints[i].lat, waypoints[i].lon);
    wpCum.push(totalM);
  }
  d.from = { lon: fromPt.lon, lat: fromPt.lat };
  d.to = { lon: toPt.lon, lat: toPt.lat };
  d.waypoints = waypoints;
  d.wpCum = wpCum;
  d.detourActive = waypoints.length > 2;
  d.nfzVersion = state.nfzVersion || 0;
  d.legM = Math.max(1, totalM);
  d.prog = 0;
  d.altStart = Math.max(6, d.alt || 26);
  d.altPeak = opts.preserveAlt
    ? Math.max(d.altStart, Math.min(96, 48 + d.legM * 0.052))
    : Math.max(d.altStart + 14, Math.min(96, 48 + d.legM * 0.052));
  d.altEnd = altEnd;
  d.curveAmpM = !d.detourActive && d.legM > 140 ? Math.min(16, d.legM * 0.03) : 0;
  if (d.curveAmpM > 0) {
    // 若自然侧偏弧线靠近禁飞区，取消弧度贴直线飞以防擦边闯入
    const mid = legPoint(d, 0.5);
    if (segmentHitsActiveNoFly(fromPt.lat, fromPt.lon, mid.lat, mid.lon)
      || segmentHitsActiveNoFly(mid.lat, mid.lon, toPt.lat, toPt.lon)) {
      d.curveAmpM = 0;
    }
  }
  d.speedCur = Number.isFinite(d.speedCur) ? d.speedCur : 0;
  d.accelNorm = 0;
}

function legPoint(d, prog) {
  const clamped = Math.max(0, Math.min(1, prog));
  const wps = d.waypoints;
  if (Array.isArray(wps) && wps.length > 2 && Array.isArray(d.wpCum) && d.wpCum.length === wps.length) {
    const targetDist = clamped * d.legM;
    for (let i = 1; i < wps.length; i++) {
      const prevD = d.wpCum[i - 1];
      const nextD = d.wpCum[i];
      if (targetDist <= nextD || i === wps.length - 1) {
        const segLen = Math.max(1e-6, nextD - prevD);
        const t = Math.max(0, Math.min(1, (targetDist - prevD) / segLen));
        return {
          lon: wps[i - 1].lon + (wps[i].lon - wps[i - 1].lon) * t,
          lat: wps[i - 1].lat + (wps[i].lat - wps[i - 1].lat) * t,
        };
      }
    }
  }
  const baseLon = d.from.lon + (d.to.lon - d.from.lon) * clamped;
  const baseLat = d.from.lat + (d.to.lat - d.from.lat) * clamped;
  if (!d.curveAmpM) return { lon: baseLon, lat: baseLat };
  const cosLat = Math.max(0.2, Math.cos((baseLat * Math.PI) / 180));
  const dx = (d.to.lon - d.from.lon) * 111320 * cosLat;
  const dy = (d.to.lat - d.from.lat) * 110574;
  const len = Math.hypot(dx, dy) || 1;
  const offset = Math.sin(Math.PI * clamped) * d.curveAmpM;
  return {
    lon: baseLon + ((dy / len) * offset) / (111320 * cosLat),
    lat: baseLat + ((-dx / len) * offset) / 110574,
  };
}

function legAlt(d, prog) {
  const base = d.altStart + (d.altEnd - d.altStart) * smoothstep01(prog);
  const archLift = Math.max(0, d.altPeak - Math.max(d.altStart, d.altEnd));
  return base + archLift * Math.pow(Math.sin(Math.PI * prog), 0.78);
}

function nextWaypointsForTakeoff(d) {
  const order = state.orders.find((o) => o.id === d.orderId);
  const pickup = order ? state.ports.get(order.from_port) : null;
  const dest = order ? state.ports.get(order.to_port) : null;
  if (!dest) return null;
  if (d.stage === 'to_dest') {
    return { mode: 'to_dest', from: { lon: d.lon, lat: d.lat }, to: dest, fromId: order.from_port, toId: order.to_port, payloadLoaded: true, order };
  }
  if (pickup && d.home.id !== pickup.id && pickup.id !== dest.id) {
    return { mode: 'to_pickup', from: d.home, to: pickup, fromId: d.home.id, toId: pickup.id, payloadLoaded: false, order };
  }
  return { mode: 'to_dest', from: d.home, to: dest, fromId: d.home.id, toId: dest.id, payloadLoaded: true, order };
}

async function recordDelivery(d, order) {
  if (!d.taskId || d._recordingArrival || (d._arrivalRetryAt || 0) > Date.now()) return;
  const taskId = d.taskId;
  if (d._arrival?.taskId !== taskId) d._arrival = { taskId, at: new Date() };
  const arrivedAt = d._arrival.at;
  d._recordingArrival = true;
  try {
    const updated = await query(
      `UPDATE task t JOIN delivery_order o ON o.id=t.order_id
       SET t.actual_arrive=?, t.status='arrived', o.status='delivered'
       WHERE t.id=? AND o.id=? AND o.status IN ('assigned','in_flight')`,
      [arrivedAt, taskId, order.id]
    );
    if (!updated.affectedRows) {
      const [saved] = await query(
        "SELECT t.actual_arrive FROM task t JOIN delivery_order o ON o.id=t.order_id WHERE t.id=? AND o.id=? AND o.status='delivered'",
        [taskId, order.id]
      );
      if (!saved?.actual_arrive) throw new Error('订单或任务已变更');
    }
    flagDeliveryTimeout(order, arrivedAt.getTime());
    order.status = 'delivered';
    if (d.taskId === taskId && d.phase === 'enroute') {
      d.phase = 'delivering';
      d.stage = 'working';
      d.timer = 6;
    }
    logEvent('landing', 1, d.id, { phase: 'delivered', orderId: order.id }, taskId);
    delete d._arrival;
    delete d._arrivalRetryAt;
  } catch (e) {
    d._arrivalRetryAt = Date.now() + 1000;
    console.warn('[delivery] 送达写入失败:', order.id, e.message);
  } finally {
    delete d._recordingArrival;
  }
}

// ---------------- 单个机体的推进 ----------------
function addMileage(d, fromLat, fromLon) {
  const travelled = haversine(fromLat, fromLon, d.lat, d.lon);
  if (travelled <= 0) return;
  d.mileageSince ??= new Date().toISOString();
  d.cumDistM += travelled;
}

function step(d, dt) {
  const ts = state.timeScale || 1;
  const scaled = dt * ts;

  switch (d.phase) {
    case 'manual': {
      // 手动手感使用实时 1x 物理速度 + 指数平滑加减速阻尼，松杆平稳悬停
      const stale = Date.now() - (d.lastCmd || 0) > 450;
      const tgtFwd = stale ? 0 : (d.manTargetFwd ?? d.speedCmd ?? 0);
      const tgtLat = stale ? 0 : (d.manTargetLat ?? 0);
      const tgtClb = stale ? 0 : (d.manTargetClimb ?? d.climbCmd ?? 0);
      const tgtYaw = stale ? 0 : (d.manTargetYaw ?? 0);

      const alpha = 1 - Math.exp(-8.5 * dt);
      d.manFwd = (d.manFwd || 0) + (tgtFwd - (d.manFwd || 0)) * alpha;
      d.manLat = (d.manLat || 0) + (tgtLat - (d.manLat || 0)) * alpha;
      d.manClimb = (d.manClimb || 0) + (tgtClb - (d.manClimb || 0)) * alpha;
      d.manYawRate = (d.manYawRate || 0) + (tgtYaw - (d.manYawRate || 0)) * alpha;

      if (Math.abs(d.manFwd) < 0.02 && tgtFwd === 0) d.manFwd = 0;
      if (Math.abs(d.manLat) < 0.02 && tgtLat === 0) d.manLat = 0;
      if (Math.abs(d.manClimb) < 0.02 && tgtClb === 0) d.manClimb = 0;
      if (Math.abs(d.manYawRate) < 0.1 && tgtYaw === 0) d.manYawRate = 0;

      if (d.manYawRate) {
        d.heading = (((d.heading + d.manYawRate * dt) % 360) + 360) % 360;
      }

      const rad = (d.heading * Math.PI) / 180;
      const northM = (d.manFwd * Math.cos(rad) - d.manLat * Math.sin(rad)) * dt;
      const eastM = (d.manFwd * Math.sin(rad) + d.manLat * Math.cos(rad)) * dt;
      const { lat, lon } = d;
      d.lat += northM / 110574;
      d.lon += eastM / (111320 * Math.cos((d.lat * Math.PI) / 180));

      const stepM = Math.hypot(northM, eastM);
      const climbStepM = Math.abs(d.manClimb * dt);
      addMileage(d, lat, lon);
      d.alt = Math.max(0, Math.min(150, d.alt + d.manClimb * dt));
      d.speedCur = Math.hypot(d.manFwd, d.manLat);
      d.vz = d.manClimb;
      d.accelNorm = Math.max(-1, Math.min(1, d.manFwd / 12));
      d.bankNorm = Math.max(-1, Math.min(1, d.manLat / 10));
      d.battery = Math.max(0, d.battery - (stepM + climbStepM * 0.4) * BATTERY_PER_M);
      const hitZone = pointInActiveNoFly(d.lat, d.lon);
      d.offRoute = !!hitZone;
      d.nfzZone = hitZone ? { id: hitZone.id, name: hitZone.name } : null;
      if (hitZone) {
        if (d._lastManualNfzId !== hitZone.id) {
          d._lastManualNfzId = hitZone.id;
          pushAlert(
            'critical',
            'NFZ_INTRUSION',
            `手动飞行闯入禁飞区：${d.id}`,
            `已进入「${hitZone.name}」(${hitZone.id})，请立即操纵驶离禁飞空域！`,
            d.id,
            d.orderId || null,
            true
          );
        }
      } else if (d._lastManualNfzId) {
        d._lastManualNfzId = null;
      }
      if (d.alt <= 0.25 && tgtClb <= 0) {
        d.alt = 0;
      }
      break;
    }
    case 'idle':
    case 'awaiting_b':
    case 'fault':
      if (d.phase === 'idle' || d.phase === 'awaiting_b') {
        d.lon = d.home.lon;
        d.lat = d.home.lat;
        d.alt = 0;
      }
      if (d.phase === 'fault') {
        d.alt = Math.max(0, d.alt - 25 * scaled);
      }
      d.speedCur = 0;
      d.simSpeedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      d.bankNorm = 0;
      d.offRoute = false;
      break;

    case 'loading':
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-8 * scaled);
      d.simSpeedCur = (d.simSpeedCur || 0) * Math.exp(-8 * scaled);
      d.accelNorm = 0;
      d.bankNorm = 0;
      if (d.alt > 12) {
        const nextAlt = d.alt + (12 - d.alt) * Math.min(1, scaled * 4);
        d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
        d.alt = nextAlt;
      } else {
        d.vz = 0;
      }
      if (d.timer <= 0) {
        d.phase = 'takeoff';
        d.takeoffAlt0 = d.alt || 0;
        d.takeoffAlt1 = 30;
        d.takeoffDur = d.stage === 'to_dest' && d.takeoffAlt0 > 4 ? 2.6 : 4.5;
        d.timer = d.takeoffDur;
      }
      break;

    case 'takeoff': {
      if (d.timer > 0) d.timer -= scaled;
      const dur = d.takeoffDur || 4.5;
      const u = Math.max(0, Math.min(1, 1 - Math.max(0, d.timer) / dur));
      const alt0 = d.takeoffAlt0 ?? 0;
      const alt1 = d.takeoffAlt1 ?? 30;
      const nextAlt = alt0 + (alt1 - alt0) * smoothstep01(u);
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;

      const plan = nextWaypointsForTakeoff(d);
      if (plan) {
        const tgtBrg = bearing(d.lat, d.lon, plan.to.lat, plan.to.lon);
        // 起飞升空过 20% 后平稳转向目标航向
        if (u > 0.2) {
          d.heading = slewAngleDeg(d.heading, tgtBrg, 195 * scaled);
        }
      }
      // 起飞后段自然前倾准备平飞，避免速度突跳
      const creep = u > 0.65 ? ((u - 0.65) / 0.35) * 4.5 : 0;
      d.simSpeedCur = creep;
      d.speedCur = creep * ts;
      d.accelNorm = u > 0.55 ? 0.55 : 0;
      d.bankNorm = 0;

      if (d.timer <= 0) {
        if (!plan) { d.phase = 'idle'; d.stage = null; d.speedCur = 0; d.simSpeedCur = 0; break; }
        d.stage = plan.mode;
        d.fromId = plan.fromId;
        d.toId = plan.toId;
        d.payloadLoaded = plan.payloadLoaded;
        setupLeg(d, plan.from, plan.to, plan.mode === 'to_pickup' ? 17 : 20);
        d.phase = 'enroute';
        if (plan.order && plan.order.status !== 'in_flight') {
          plan.order.status = 'in_flight';
          query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [plan.order.id]).catch(() => {});
        }
      }
      break;
    }

    case 'enroute':
    case 'returning': {
      if (d.phase === 'enroute' && d.stage === 'to_dest' && d.prog >= 1) {
        const order = state.orders.find((o) => o.id === d.orderId);
        if (order) void recordDelivery(d, order);
        break;
      }
      if (d.paused) {
        d.speedCur = (d.speedCur || 0) * Math.exp(-8 * dt);
        d.simSpeedCur = (d.simSpeedCur || 0) * Math.exp(-8 * dt);
        d.vz = 0;
        d.accelNorm = 0;
        d.bankNorm = 0;
        break;
      }
      if ((d.nfzVersion || 0) !== (state.nfzVersion || 0) && d.to) {
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.to, d.altEnd ?? 20, { allowStartInside: true, preserveAlt: true });
        if (d.detourActive) {
          pushAlert('info', 'NFZ_REROUTE', `${d.id} 自动避让重规划航线`, `检测到空域变更，已切换 ${d.waypoints.length} 点绕飞路径`, d.id, d.orderId || null, false);
        }
      }
      const legM = Math.max(1, d.legM || 1);
      const distDone = d.prog * legM;
      const distRem = Math.max(0, (1 - d.prog) * legM);
      const accelDist = Math.min(legM * 0.25, 110);
      const brakeDist = Math.min(legM * 0.28, 130);
      const fAcc = distDone < accelDist ? 0.24 + 0.76 * smoothstep01(distDone / Math.max(1, accelDist)) : 1;
      const fBrk = distRem < brakeDist ? 0.16 + 0.84 * smoothstep01(distRem / Math.max(1, brakeDist)) : 1;
      const targetSimSpeed = CRUISE_MPS * Math.min(fAcc, fBrk);
      const prevSimSpeed = d.simSpeedCur || 0;
      const curSimSpeed = prevSimSpeed + (targetSimSpeed - prevSimSpeed) * Math.min(1, scaled * 6.5);
      d.simSpeedCur = curSimSpeed;
      d.speedCur = curSimSpeed * ts;
      d.accelNorm = Math.max(-1, Math.min(1, ((targetSimSpeed - prevSimSpeed) / CRUISE_MPS) * 2.4 + (fBrk < 0.96 ? -(1 - fBrk) * 0.9 : fAcc < 0.96 ? (1 - fAcc) * 0.65 : 0)));
      d.bankNorm = 0;

      const stepM = curSimSpeed * scaled;
      const frac = legM > 1 ? stepM / legM : 1;
      d.prog = Math.min(1, d.prog + frac);
      d.battery = Math.max(0, d.battery - stepM * BATTERY_PER_M);

      const pt = legPoint(d, d.prog);
      const lookProg = Math.min(1, d.prog + Math.min(0.035, 22 / legM));
      const lookPt = legPoint(d, lookProg);
      if (lookProg > d.prog + 1e-5) {
        const tgtBrg = bearing(pt.lat, pt.lon, lookPt.lat, lookPt.lon);
        d.heading = slewAngleDeg(d.heading, tgtBrg, 220 * scaled);
      }
      const { lat, lon } = d;
      d.lon = pt.lon;
      d.lat = pt.lat;
      addMileage(d, lat, lon);
      const nextAlt = legAlt(d, d.prog);
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;
      const autoHitZone = pointInActiveNoFly(d.lat, d.lon);
      d.offRoute = !!autoHitZone;
      d.nfzZone = autoHitZone ? { id: autoHitZone.id, name: autoHitZone.name } : null;

      // 低电量自动返航：留不够回程电量就放弃当前任务
      if (d.phase === 'enroute') {
        const home = d.home;
        const distHome = haversine(d.lat, d.lon, home.lat, home.lon);
        const need = distHome * BATTERY_PER_M * 1.25 + 5;
        if (d.battery < need) {
          d.toId = home.id;
          setupLeg(d, { lon: d.lon, lat: d.lat }, home, 22);
          d.phase = 'returning';
          d.stage = 'returning';
          // 弃单：订单退回池子并挂起，等人工改派
          if (d.orderId) {
            const o = state.orders.find((x) => x.id === d.orderId);
            if (o) {
              o.status = 'pending';
              o.hold = true;
              o.aborted = true;
              o.reason = '低电量弃单';
              query("UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('assigned','in_flight')", [o.id]).catch(() => {});
            }
          }
          logEvent('low_battery', 2, d.id, {
            battery: Math.round(d.battery),
            need: Math.round(need),
            aborted: d.orderId,
          });
        }
      }

      if (d.prog >= 1) {
        if (d.phase === 'enroute' && d.stage === 'to_pickup') {
          // 抵达起运点柔和降高装货，准备飞往终点
          d.phase = 'loading';
          d.stage = 'to_dest';
          d.timer = 2.4;
        } else if (d.phase === 'enroute') {
          const order = state.orders.find((o) => o.id === d.orderId);
          if (order) void recordDelivery(d, order);
        } else {
          d.phase = 'landing';
          d.stage = null;
          d.landingAlt0 = Math.max(4, d.alt);
          d.landingDur = 4.2;
          d.timer = d.landingDur;
        }
      }
      break;
    }

    case 'delivering':
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-7 * scaled);
      d.accelNorm = 0;
      {
        const nextAlt = d.alt + (15 - d.alt) * Math.min(1, scaled * 3.5);
        d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
        d.alt = nextAlt;
      }
      if (d.timer <= 0) {
        const back = d.home;
        d.toId = back.id;
        d.payloadLoaded = false;
        d.hatchLocked = true;
        setupLeg(d, { lon: d.lon, lat: d.lat }, back, 22);
        d.speedCur = 2.5;
        d.phase = 'returning';
        d.stage = 'returning';
      }
      break;

    case 'landing': {
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-7 * dt);
      d.accelNorm = 0;
      const dur = d.landingDur || Math.max(1, (d.landingAlt0 || d.alt) / 25);
      const u = Math.max(0, Math.min(1, 1 - Math.max(0, d.timer) / dur));
      const alt0 = d.landingAlt0 ?? d.alt;
      const nextAlt = alt0 * (1 - smoothstep01(u));
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;
      if (d.timer <= 0) {
        d.alt = 0;
        d.vz = 0;
        d.speedCur = 0;
        d.battery = Math.max(5, d.battery - 2);
        d.payloadLoaded = false;
        d.hatchLocked = true;
        if (d.landedAway) {
          d.phase = 'landed';
        } else {
          d.phase = d.battery < 50 ? 'charging' : 'idle';
        }
        if (d.taskId) {
          query('UPDATE task SET status=? WHERE id=?', ['done', d.taskId]).catch(() => {});
          query('UPDATE drone SET total_flights = total_flights + 1, current_task_id = NULL WHERE id=?', [d.id]).catch(() => {});
          const prof = state.profiles.get(d.id);
          if (prof) {
            prof.totalFlights = (prof.totalFlights || 0) + 1;
            prof.batteryCycles = (prof.batteryCycles || 0) + 1;
            query('UPDATE drone_profile SET battery_cycles=? WHERE drone_id=?', [prof.batteryCycles, d.id]).catch(() => {});
          }
          state.stats.completed++;
        }
        d.taskId = null;
        d.orderId = null;
        d.fromId = null;
        d.toId = null;
        d.from = null;
        d.to = null;
        d.dirty = true;
      }
      break;
    }

    case 'landed':
      d.alt = 0;
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      break;

    case 'hovering':
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      break;

    case 'charging':
      d.battery = Math.min(100, d.battery + CHARGE_PCT_PER_S * scaled);
      d.lon = d.home.lon;
      d.lat = d.home.lat;
      d.alt = 0;
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      if (d.battery >= 100) d.phase = 'idle';
      break;
  }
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
    state.events.unshift({ ts: new Date(), kind: 'dispatch', severity: 0, drone_id: null, payload: { new_order: order.id, from: a.id, to: b.id } });
  } catch (e) {
    console.error('[sim] 订单落库失败', e.message);
  }
}

// ---------------- 遥测录制（用于回放） ----------------
let lastRecord = 0;
let recording = false;
async function recordTelemetry() {
  const now = Date.now();
  if (recording || now - lastRecord < 1000) return;
  lastRecord = now;

  const rows = [];
  const vals = [];
  for (const d of state.drones.values()) {
    rows.push('(?,?,?,?,?,?,?)');
    vals.push(
      d.id,
      new Date(now),
      Number(d.lon.toFixed(7)),
      Number(d.lat.toFixed(7)),
      Math.round(d.alt),
      Number((d.speedCur || 0).toFixed(1)),
      Number(d.battery.toFixed(1))
    );
  }
  if (!rows.length) return;
  recording = true;
  try {
    await query(
      `INSERT IGNORE INTO telemetry_1s (drone_id,ts,lon,lat,alt_m,speed_mps,battery)
       VALUES ${rows.join(',')}`,
      vals
    );
    state.lastTelemetryAt = now;
  } catch (e) {
    /* 录制失败不影响主流程 */
  } finally {
    recording = false;
  }
}

// ---------------- 落库（低频） ----------------
let lastPersist = 0;
let persisting = false;
async function persist() {
  const now = Date.now();
  if (persisting || !state.drones.size || now - lastPersist < 1000) return;
  lastPersist = now;
  persisting = true;
  const jobs = [];
  for (const d of state.drones.values()) {
    if (d._faulting) continue;
    const status =
      d.phase === 'idle' ? 'idle' :
      d.phase === 'loading' ? 'loading' :
      d.phase === 'takeoff' ? 'takeoff' :
      d.phase === 'enroute' || d.phase === 'returning' ? 'enroute' :
      d.phase === 'delivering' || d.phase === 'hovering' ? 'hovering' :
      d.phase === 'landing' ? 'landing' :
      d.phase === 'charging' ? 'charging' :
      d.phase === 'fault' ? 'fault' :
      d.phase === 'manual' ? 'hovering' : 'idle';

    const distance = Number(d.cumDistM.toFixed(2));
    const battery = Number(d.battery.toFixed(1));
    if (d.mileageSince && distance > (d.persistedMileage ?? 0)) {
      jobs.push(query(
        "UPDATE drone SET status=?, battery_pct=?, extra=JSON_SET(COALESCE(extra,JSON_OBJECT()), '$.cumDistM', ?, '$.mileageSince', ?) WHERE id=?",
        [status, battery, distance, d.mileageSince, d.id]
      ).then(() => { d.persistedMileage = distance; }));
    } else {
      jobs.push(query('UPDATE drone SET status=?, battery_pct=? WHERE id=?', [status, battery, d.id]));
    }
  }
  const writes = await Promise.allSettled(jobs);
  if (writes.every((write) => write.status === 'fulfilled')) state.lastPersistAt = now;
  persisting = false;
}

// ---------------- 快照 ----------------
function snapshot() {
  const drones = [];
  for (const d of state.drones.values()) {
    const status =
      d.phase === 'idle' ? 'idle' :
      d.phase === 'awaiting_b' ? 'awaiting_b' :
      d.phase === 'fault' ? 'fault' :
      d.phase === 'loading' ? 'loading' :
      d.phase === 'takeoff' ? 'takeoff' :
      d.phase === 'enroute' ? 'enroute' :
      d.phase === 'delivering' || d.phase === 'hovering' ? 'hovering' :
      d.phase === 'returning' ? 'returning' :
      d.phase === 'landing' ? 'landing' :
      d.phase === 'charging' ? 'charging' :
      d.phase === 'manual' ? 'manual' : 'idle';

    const order = d.orderId ? state.orders.find((o) => o.id === d.orderId) : null;
    const destPort = order ? state.ports.get(order.to_port) : null;
    const pickupPort = order ? state.ports.get(order.from_port) : null;
    const isPickupLeg =
      !!pickupPort &&
      (d.stage === 'to_pickup' ||
        ((d.phase === 'loading' || d.phase === 'takeoff' || d.phase === 'awaiting_b') &&
          d.stage !== 'to_dest' &&
          d.home &&
          pickupPort.id !== d.home.id));
    let distToPickupM = 0;
    let distToDestM = 0;
    if (d.phase === 'enroute' && destPort) {
      if (d.stage === 'to_pickup' && pickupPort) {
        distToPickupM = haversine(d.lat, d.lon, pickupPort.lat, pickupPort.lon);
        distToDestM = distToPickupM + haversine(pickupPort.lat, pickupPort.lon, destPort.lat, destPort.lon);
      } else {
        distToDestM = haversine(d.lat, d.lon, destPort.lat, destPort.lon);
      }
    } else if ((d.phase === 'loading' || d.phase === 'takeoff' || d.phase === 'awaiting_b') && destPort) {
      if (isPickupLeg && pickupPort) {
        distToPickupM = haversine(d.lat, d.lon, pickupPort.lat, pickupPort.lon);
        distToDestM = distToPickupM + haversine(pickupPort.lat, pickupPort.lon, destPort.lat, destPort.lon);
      } else {
        distToDestM = haversine(d.lat, d.lon, destPort.lat, destPort.lon);
      }
    }
    const legDistM = Math.round(isPickupLeg ? distToPickupM : distToDestM);
    const ts = state.timeScale || 1;
    const etaSec = distToDestM > 0 ? Math.max(1, Math.ceil(distToDestM / (CRUISE_MPS * ts))) : 0;
    const legEtaSec = legDistM > 0 ? Math.max(1, Math.ceil(legDistM / (CRUISE_MPS * ts))) : 0;
    const prof = state.profiles.get(d.id);
    const stationDistM = d.home ? Math.round(haversine(d.home.lat, d.home.lon, d.lat, d.lon)) : 0;
    const cycles = Number(prof?.batteryCycles || 0);
    const isAged = cycles > 180;
    const rangeKm = Number(((d.battery / 100) * 9.0).toFixed(1));
    const locationName =
      d.phase === 'idle' || d.phase === 'charging' || d.phase === 'awaiting_b'
        ? (d.home?.name || d.home?.id || '机巢')
        : d.toId
        ? `飞往 ${state.ports.get(d.toId)?.name || d.toId}`
        : d.phase === 'manual'
        ? 'B岗人工驾驶空域'
        : '巡检空域';

    let planMeta = null;
    if (order) {
      const routeM =
        (pickupPort && d.home && d.home.id !== pickupPort.id ? haversine(d.home.lat, d.home.lon, pickupPort.lat, pickupPort.lon) : 0) +
        (pickupPort && destPort ? haversine(pickupPort.lat, pickupPort.lon, destPort.lat, destPort.lon) : 0);
      planMeta = {
        orderId: order.id,
        fromName: pickupPort?.name || order.from_port,
        toName: destPort?.name || order.to_port,
        routeDistM: Math.round(routeM),
        estBatteryPct: Math.round(routeM * 2 * BATTERY_PER_M * 1.3),
        etaTargetAt: order.etaTargetAt || null,
        etaSec,
        bConfirmed: !!order.bConfirmed,
        dispatchMode: order.dispatchMode || 'auto',
      };
    }

    drones.push({
      id: d.id,
      lon: Number(d.lon.toFixed(7)),
      lat: Number(d.lat.toFixed(7)),
      alt: Number(d.alt.toFixed(2)),
      heading: Number(d.heading.toFixed(2)),
      status,
      stage: d.stage || null,
      orderId: d.orderId || null,
      legTarget: isPickupLeg ? 'pickup' : 'dest',
      distToPickupM: Math.round(distToPickupM),
      legDistM,
      legEtaSec,
      distToDestM: Math.round(distToDestM),
      etaSec,
      speedMps: Number((d.speedCur || 0).toFixed(1)),
      vz: Number((d.vz || 0).toFixed(1)),
      vx: Number((d.manLat || 0).toFixed(2)),
      manFwd: Number((d.manFwd || 0).toFixed(2)),
      accelNorm: Number((d.accelNorm || 0).toFixed(2)),
      bankNorm: Number((d.bankNorm || 0).toFixed(2)),
      cumDistM: Math.round(d.cumDistM || 0),
      stationDistM,
      payloadLoaded: !!d.payloadLoaded,
      hatchLocked: d.hatchLocked !== false,
      offRoute: !!d.offRoute,
      nfzZoneId: d.nfzZone?.id || null,
      nfzZoneName: d.nfzZone?.name || null,
      detourActive: !!(d.detourActive && (status === 'enroute' || status === 'returning')),
      manual: !!d.manual,
      manualHolder: d.manualHolder || null,
      battery: Number(d.battery.toFixed(1)),
      rangeKm,
      model: prof?.model || d.model,
      maxPayloadKg: prof?.maxPayloadKg || 50,
      reviewStatus: prof?.reviewStatus || 'approved',
      homeId: d.home?.id || null,
      homeName: d.home?.name || null,
      locationName,
      weeklySlots: prof?.weeklySlots || '周一至周日 07:00-19:00',
      opsDays: prof?.opsDays || 0,
      ageYears: prof?.ageYears || 1.0,
      batteryCycles: cycles,
      isAged,
      airspaceZone: prof?.airspaceZone || '全区适飞走廊',
      radiusKm: prof?.radiusKm || 3.5,
      unitCost: state.dispatchCostModel?.perTripCost ?? null,
      healthScore: prof?.healthScore || 95,
      lossScore: prof?.lossScore || 5,
      opsScore: prof?.opsScore || 94,
      lastMaint: prof?.lastMaint || '2026-11-20',
      insuranceExpiry: prof?.insuranceExpiry || '2027-06-30',
      totalFlights: prof?.totalFlights || 0,
      planMeta,
      task: d.taskId,
      landed: !!d.landedAway,
      fromId: d.fromId || null,
      toId: d.toId || null,
      legFrom: d.from ? [Number(d.from.lon.toFixed(7)), Number(d.from.lat.toFixed(7))] : null,
      legTo: d.to ? [Number(d.to.lon.toFixed(7)), Number(d.to.lat.toFixed(7))] : null,
      routeWaypoints: (status === 'enroute' || status === 'returning') && Array.isArray(d.waypoints)
        ? d.waypoints.map((p) => [Number(p.lon.toFixed(7)), Number(p.lat.toFixed(7))])
        : null,
    });
  }
  const avgElapsedMs = state.stats.matchCount > 0 ? Math.round(state.stats.totalMatchMs / state.stats.matchCount) : 1;
  const enrichedOrders = state.orders.slice(0, 24).map((o) => {
    const fp = state.ports.get(o.from_port);
    const tp = state.ports.get(o.to_port);
    let chainStage = '待确认';
    if (o.status === 'delivered') chainStage = '已回单';
    else if (o.status === 'in_flight') chainStage = '作业中';
    else if (o.status === 'awaiting_b') chainStage = '已派单（待B确认）';
    else if (o.status === 'assigned') chainStage = o.bConfirmed ? 'B已接单' : '已派单（备飞）';
    else if (o.status === 'cancelled') chainStage = '已取消';
    else if (o.status === 'pending' && o.confirmStatus !== 'unconfirmed') {
      chainStage = !o.hold && o.dispatchMode === 'confirm_b' ? '待派给 B 岗' : '待撮合';
    }
    return {
      ...o,
      fromName: fp?.name || o.from_port,
      toName: tp?.name || o.to_port,
      taskChainStage: chainStage,
    };
  });

  return {
    ts: Date.now(),
    timeScale: state.timeScale,
    cruiseMps: CRUISE_MPS,
    autoConfirmOrders: state.autoConfirmOrders,
    defaultDispatchMode: state.defaultDispatchMode,
    count: drones.length,
    moving: drones.filter((x) => x.status === 'enroute' || x.status === 'returning' || x.status === 'manual').length,
    dispatched: state.stats.dispatched,
    completed: state.stats.completed,
    drones,
    orders: enrichedOrders,
    awaitingBOrders: state.orders.filter((o) => o.status === 'awaiting_b').map((o) => {
      const d = state.drones.get(o.assignedDrone);
      const prof = state.profiles.get(o.assignedDrone);
      const fp = state.ports.get(o.from_port);
      const tp = state.ports.get(o.to_port);
      return {
        id: o.id,
        from_port: o.from_port,
        to_port: o.to_port,
        fromName: fp?.name || o.from_port,
        toName: tp?.name || o.to_port,
        weight_kg: o.weight_kg,
        droneId: o.assignedDrone,
        taskId: d?.taskId,
        model: prof?.model || d?.model || 'DJI T100S',
        serviceType: o.extra?.serviceType || 'lift',
        source: o.extra?.source || 'dispatch',
        receiverName: o.extra?.farmerName || o.extra?.receiverName || '彭城坝农户',
        cargoName: o.extra?.cargoName || o.extra?.material || o.extra?.crop || (o.extra?.serviceType === 'spray' ? '植保药液' : o.extra?.serviceType === 'spread' ? '农资化肥' : '生鲜农产'),
        ...preflightChecks(o, d),
        remainSec: Math.max(0, Math.ceil(((o.confirmDeadlineAt || 0) - Date.now()) / 1000)),
        timedOut: !!o.confirmTimeoutAlerted,
      };
    }),
    orderStats: {
      unconfirmed: state.orders.filter((o) => o.status === 'pending' && o.confirmStatus === 'unconfirmed').length,
      pending: state.orders.filter((o) => o.status === 'pending').length,
      assigned: state.orders.filter((o) => o.status === 'assigned' || o.status === 'in_flight' || o.status === 'awaiting_b').length,
      delivered: state.orders.filter((o) => o.status === 'delivered').length,
      total: state.orders.length,
    },
    weatherMeltdown: state.weatherMeltdown,
    noflyZones: state.noflyZones,
    alerts: state.alerts.slice(0, 12),
    matchMetrics: {
      lastElapsedMs: state.stats.lastElapsedMs || 1,
      avgElapsedMs,
      approvedCount: [...state.profiles.values()].filter((p) => p.reviewStatus === 'approved').length,
    },
    conflicts: state.conflicts || [],
  };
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

function checkOperationalTimers(now) {
  for (const o of state.orders) {
    if (o.status === 'awaiting_b') flagConfirmationTimeout(o, now);
    if (o.status === 'assigned' || o.status === 'in_flight') {
      const drone = state.drones.get(o.assignedDrone);
      const arrival = drone?.orderId === o.id && drone._arrival?.taskId === drone.taskId ? drone._arrival : null;
      flagDeliveryTimeout(o, arrival?.at.getTime() ?? now);
    }
  }
  if (state.weatherMeltdown.active && state.weatherMeltdown.landBatches.length) {
    const elapsedSec = Math.max(0, (now - state.weatherMeltdown.startedAt) / 1000);
    for (const b of state.weatherMeltdown.landBatches) {
      b.done = Math.min(b.total, Math.floor(elapsedSec / 6) + (b.total > 0 ? 1 : 0));
      b.remainSec = Math.max(0, (b.total - b.done) * 6);
    }
  }
  if (!state._lastOrphanCheck || now - state._lastOrphanCheck >= 5000) {
    state._lastOrphanCheck = now;
    if (!state.weatherMeltdown.active) {
      const busyPhases = new Set(['loading', 'takeoff', 'enroute', 'manual', 'awaiting_b', 'delivering']);
      const activeOrderIds = new Set(
        [...state.drones.values()]
          .filter((d) => d.orderId && busyPhases.has(d.phase))
          .map((d) => d.orderId)
      );
      for (const o of state.orders) {
        if (activeOrderIds.has(o.id)) {
          if (o._orphanSeenAt) delete o._orphanSeenAt;
          continue;
        }
        if ((o.status === 'assigned' || o.status === 'in_flight') && !o.hold) {
          if (!o._orphanSeenAt) {
            o._orphanSeenAt = now;
          } else if (now - o._orphanSeenAt >= 4000) {
            delete o._orphanSeenAt;
            for (const d of state.drones.values()) {
              if (d.orderId === o.id) {
                d.orderId = null;
                d.taskId = null;
                d.stage = null;
              }
            }
            o.status = 'pending';
            o.assignedDrone = null;
            o.reason = '异常脱管·自动重排队';
            query(
              'UPDATE delivery_order SET status=? WHERE id=? AND status IN (?,?)',
              ['pending', o.id, 'assigned', 'in_flight']
            ).catch(() => {});
            pushAlert('warn', 'ORPHAN_RECOVER', `订单 ${o.id} 脱管自愈`, '执飞机体异常停滞，已自动恢复为待派单状态', null, o.id);
          }
        }
      }
    }
  }
}

async function start() {
  await loadDispatchControl();
  const [kind] = await query("SHOW COLUMNS FROM event_log LIKE 'kind'");
  const indexes = await query("SHOW INDEX FROM event_log WHERE Key_name='idx_event_drone_ts'");
  const migration = [];
  if (kind.Type.startsWith('enum(')) migration.push('MODIFY COLUMN kind VARCHAR(48) NOT NULL');
  if (!indexes.length) migration.push('ADD INDEX idx_event_drone_ts (drone_id, ts, id)');
  if (migration.length) await query(`ALTER TABLE event_log ${migration.join(', ')}`);
  await loadStatic();
  console.log(`[sim] 载入 ${state.ports.size} 个起降点 / ${state.drones.size} 架无人机`);

  let last = Date.now();
  let lastAux = 0;
  let lastRefresh = state.loadedAt;
  let refreshing = false;
  setInterval(() => {
    const now = Date.now();
    const dt = Math.min(1, (now - last) / 1000);
    last = now;

    for (const d of state.drones.values()) step(d, dt);
    state.lastTickAt = now;

    if (now - lastAux >= 250) {
      lastAux = now;
      checkOperationalTimers(now);
      if (AUTO_GEN_ORDERS) maybeNewOrder().catch(() => {});
      tryDispatch().catch(() => {});

      if (!refreshing && now - lastRefresh >= REFRESH_MS) {
        lastRefresh = now;
        refreshing = true;
        loadStatic().catch((e) => console.error('[sim] 刷新失败', e.message)).finally(() => { refreshing = false; });
      }
      persist();
      recordTelemetry();
      if (!state.lastConflictAt || now - state.lastConflictAt > 500) {
        state.lastConflictAt = now;
        detectConflicts();
      }
    }
  }, 50);
}

// ---- 手动接管（带操控互斥锁 + 双摇杆连续矢量速度） ----
function manualControl(droneId, cmd) {
  const d = state.drones.get(droneId);
  if (!d) throw new Error('机体不存在: ' + droneId);
  if (d.phase === 'awaiting_b' || d._confirming || d._assigning) {
    throw dispatchConflict('接单安检完成后才能手动操控');
  }
  const holder = cmd.holder || 'B-default';

  const zeroManualTargets = () => {
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.manTargetFwd = 0;
    d.manTargetLat = 0;
    d.manTargetClimb = 0;
    d.manTargetYaw = 0;
    d.manFwd = 0;
    d.manLat = 0;
    d.manClimb = 0;
    d.manYawRate = 0;
    d.bankNorm = 0;
  };

  if (cmd.on === false) {
    if (d.manualHolder && d.manualHolder !== holder && !cmd.force) {
      throw new Error(`机体正由席位 ${d.manualHolder} 接管`);
    }
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    zeroManualTargets();

    // 若交还前该机仍携带有未完结订单，自动无缝恢复该航段继续执飞
    const activeOrder = d.orderId ? state.orders.find((o) => o.id === d.orderId) : null;
    if (activeOrder && activeOrder.status !== 'delivered' && activeOrder.status !== 'cancelled') {
      const targetPort = d.stage === 'to_pickup'
        ? state.ports.get(activeOrder.from_port)
        : state.ports.get(activeOrder.to_port);
      if (targetPort) {
        d.toId = targetPort.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, targetPort, d.stage === 'to_pickup' ? 17 : 20);
        d.phase = 'enroute';
        if (activeOrder.status !== 'in_flight') {
          activeOrder.status = 'in_flight';
          query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [activeOrder.id]).catch(() => {});
        }
        logEvent('takeoff', 1, d.id, { cmd: 'manual_release_resume', holder, order: activeOrder.id });
        return { ok: true, manual: false, resumedOrder: activeOrder.id };
      }
    }

    if (d.alt > 2 && d.stage === 'returning' && d.home) {
      d.toId = d.home.id;
      setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
      d.phase = 'returning';
    } else {
      d.phase = d.alt > 2 ? 'hovering' : 'idle';
    }
    logEvent('takeoff', 1, d.id, { cmd: 'manual_release', holder });
    return { ok: true, manual: false };
  }

  if (cmd.on === true) {
    if (d.phase === 'charging' || d.phase === 'loading') throw new Error('该机正在充电或装货，不能接管');
    if (d.phase === 'fault') throw new Error('该机处于故障状态，请先复位');
    if (d.manual && d.manualHolder && d.manualHolder !== holder) {
      throw new Error(`互斥锁保护：${d.id} 正由 ${d.manualHolder} 操控中`);
    }
    d.manual = true;
    d.manualHolder = holder;
    d.phase = 'manual';
    zeroManualTargets();
    d.lastCmd = Date.now();
    logEvent('takeoff', 1, d.id, { cmd: 'manual_takeover', holder });
    return { ok: true, manual: true, holder };
  }

  if (!d.manual) return { ok: false, note: '未接管' };
  if (d.manualHolder && d.manualHolder !== holder) return { ok: false, note: '操控互斥锁占用' };
  if (Number.isFinite(cmd.heading) && cmd.yawRate == null) {
    d.heading = ((cmd.heading % 360) + 360) % 360;
  }
  const fwd = cmd.vz !== undefined ? Number(cmd.vz) : Number(cmd.speed || 0);
  const lat = cmd.vx !== undefined ? Number(cmd.vx) : 0;
  const clb = cmd.climb !== undefined ? Number(cmd.climb) : 0;
  const yaw = cmd.yawRate !== undefined ? Number(cmd.yawRate) : 0;
  d.manTargetFwd = Math.max(-10, Math.min(12, Number.isFinite(fwd) ? fwd : 0));
  d.manTargetLat = Math.max(-10, Math.min(10, Number.isFinite(lat) ? lat : 0));
  d.manTargetClimb = Math.max(-6, Math.min(6, Number.isFinite(clb) ? clb : 0));
  d.manTargetYaw = Math.max(-120, Math.min(120, Number.isFinite(yaw) ? yaw : 0));
  d.speedCmd = d.manTargetFwd;
  d.climbCmd = d.manTargetClimb;
  d.lastCmd = Date.now();
  return { ok: true, manual: true };
}

// ---- 改派：把弃单重新派给可用运力 ----
async function redispatch(orderId) {
  const order = await getDispatchOrder(orderId);
  assertPendingOrder(order);
  if (order.confirmStatus !== 'confirmed') throw dispatchConflict('请先人工确认订单');
  const lockedDrone = [...state.drones.values()].find((d) => d.orderId === orderId && (d.manual || d.phase === 'manual'));
  if (lockedDrone) {
    throw new Error(`互斥锁保护：${lockedDrone.id} 正由 B岗驾驶中·锁定，平台不可强行改派`);
  }
  const cands = scoreCandidates(order);
  const best = cands.find((c) => !c.reject);
  if (!best) throw dispatchConflict('当前无通过五约束的运力，稍后再试');
  const result = await assign(state.drones.get(best.drone), order, 1, order.dispatchMode);
  order.aborted = false;
  order.reason = null;
  return result;
}

// ---- 冲突检测：水平 < 50 m 且高度差 < 30 m ----
const CONFLICT_H = 50;
const CONFLICT_V = 30;
const conflictSeen = new Map();

function detectConflicts() {
  const flying = [...state.drones.values()].filter((d) => d.alt > 5);
  const list = [];
  for (let i = 0; i < flying.length; i++) {
    for (let j = i + 1; j < flying.length; j++) {
      const a = flying[i];
      const b = flying[j];
      const dist = haversine(a.lat, a.lon, b.lat, b.lon);
      const dv = Math.abs(a.alt - b.alt);
      if (dist < CONFLICT_H && dv < CONFLICT_V) {
        list.push({ a: a.id, b: b.id, dist: Math.round(dist), dv: Math.round(dv) });
      }
    }
  }

  for (const c of list) {
    const key = [c.a, c.b].sort().join('|');
    const last = conflictSeen.get(key) || 0;
    if (Date.now() - last > 30000) {
      conflictSeen.set(key, Date.now());
      logEvent('conflict', 3, c.a, { other: c.b, dist: c.dist });
    }
  }

  state.conflicts = list;
  return list;
}

// ---- 冲突处置：降高 / 侧向避让 / 悬停等待 ----
function resolveConflict(aId, bId, action) {
  const a = state.drones.get(aId);
  const b = state.drones.get(bId);
  if (!a || !b) throw new Error('机体不存在');

  const low = a.alt <= b.alt ? a : b;

  if (action === 'descend') {
    low.alt = Math.max(8, low.alt - 40);
    low.climbCmd = 0;
    logEvent('reroute', 2, low.id, { action: 'descend', reason: 'conflict', with: low === a ? b.id : a.id });
  } else if (action === 'avoid') {
    const mover = (a.prog || 0) >= (b.prog || 0) ? a : b;
    const rad = ((mover.heading || 0) * Math.PI) / 180;
    const perp = rad + Math.PI / 2;
    const m = 70;
    mover.lat += (m * Math.cos(perp)) / 110574;
    mover.lon += (m * Math.sin(perp)) / (111320 * Math.cos((mover.lat * Math.PI) / 180));
    logEvent('reroute', 2, mover.id, { action: 'avoid', reason: 'conflict' });
  } else if (action === 'hold') {
    for (const d of [a, b]) {
      d.speedCmd = 0;
      d.climbCmd = 0;
    }
    logEvent('delay', 1, a.id, { action: 'hold', reason: 'conflict' });
  } else {
    throw new Error('未知处置动作: ' + action);
  }

  detectConflicts();
  return { ok: true, action, conflicts: state.conflicts };
}

// ---- 演示用：把一架在飞的机电池打到 8%，触发低电量弃单 ----
function injectAbort() {
  const flying = [...state.drones.values()].filter((d) => d.phase === 'enroute');
  if (!flying.length) throw new Error('当前没有在途的机，稍后再试');
  const d = flying[0];
  d.battery = 8;
  return { ok: true, drone: d.id, order: d.orderId || null };
}

// ---- 演示用：注入一次近距离冲突（两架机悬停在同一片空域） ----
function injectConflict() {
  const ds = [...state.drones.values()].filter((d) => !['charging', 'loading', 'awaiting_b'].includes(d.phase)
    && !d._assigning && !d._confirming);
  if (ds.length < 2) throw new Error('可用机体不足两架');
  const [a, b] = ds;
  const base = state.ports.get('P04') || [...state.ports.values()][0];

  for (const d of [a, b]) {
    d.manual = true;
    d.phase = 'manual';
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.lastCmd = Date.now();
    d.alt = 60;
  }
  a.lon = base.lon;
  a.lat = base.lat;
  b.lon = base.lon + 0.00032; // ≈ 30 m 东
  b.lat = base.lat + 0.00009; // ≈ 10 m 北
  detectConflicts();
  return { ok: true, pair: [a.id, b.id] };
}

// ---- 事件：内存 + 落库（回放要用） ----
function logEvent(kind, severity, droneId, payload, taskId = state.drones.get(droneId)?.taskId ?? null) {
  const ev = { ts: new Date(), kind, severity, drone_id: droneId, task_id: taskId, payload };
  state.events.unshift(ev);
  if (state.events.length > 60) state.events.pop();
  query(
    'INSERT INTO event_log (ts,drone_id,task_id,kind,severity,payload) VALUES (?,?,?,?,?,?)',
    [ev.ts, droneId, taskId, kind, severity, JSON.stringify(payload || {})]
  ).catch(() => {});
}

// ---- 地面指令：返航 / 原地降落 ----
async function droneCommand(droneId, cmd, opts = {}) {
  const d = state.drones.get(droneId);
  if (!d) throw new Error('机体不存在: ' + droneId);
  if (d._assigning && cmd !== 'estop') throw new Error('机体正在接受调度');
  if (d.phase === 'awaiting_b') {
    if (cmd === 'land') return { ok: true, note: '已在地面' };
    if (cmd !== 'return' && cmd !== 'estop') throw dispatchConflict('请先完成 B 岗安检');
  }

  if ((d.manual || d.phase === 'manual') && opts.source === 'C' && cmd !== 'estop') {
    throw new Error(`互斥锁保护：${d.id} 正由 B岗驾驶中·锁定，平台无权抢控`);
  }

  const clearManualState = () => {
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.manFwd = 0;
    d.manLat = 0;
    d.manClimb = 0;
    d.manYawRate = 0;
    d.manTargetFwd = 0;
    d.manTargetLat = 0;
    d.manTargetClimb = 0;
    d.manTargetYaw = 0;
    d.bankNorm = 0;
  };

  if (cmd === 'return') {
    if (d.phase === 'idle' || d.phase === 'charging') {
      return { ok: true, note: '已在机巢' };
    }
    const waitingForB = d.phase === 'awaiting_b';
    clearManualState();
    const orphanedId = d.orderId;
    if (orphanedId) {
      d.orderId = null;
      d.taskId = null;
      const o = state.orders.find((x) => x.id === orphanedId);
      if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
        o.status = 'pending';
        o.hold = false;
        o.assignedDrone = null;
        o.reason = '返航撤单·重新排队';
        query(
          'UPDATE delivery_order SET status=?, dispatch_hold=0 WHERE id=? AND status <> ?',
          ['pending', orphanedId, 'delivered']
        ).catch(() => {});
      }
    }
    if (waitingForB && d.alt <= 1) {
      d.phase = 'idle';
      d.stage = null;
      return { ok: true, phase: 'idle', note: '已撤回待安检任务' };
    }
    d.toId = d.home.id;
    setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
    d.phase = 'returning';
    d.landedAway = false;
    logEvent('reroute', 1, d.id, { cmd: 'return' });
    return { ok: true, phase: 'returning' };
  }

  if (cmd === 'land') {
    if (d.phase === 'landing' || d.phase === 'landed' || d.alt <= 1) {
      clearManualState();
      if (d.alt <= 1) d.phase = 'idle';
      return { ok: true, note: '已在地面' };
    }
    clearManualState();
    d.phase = 'landing';
    d.landingAlt0 = Math.max(2, d.alt);
    d.landingDur = Math.max(1.5, d.alt / 18);
    d.timer = d.landingDur;
    d.landedAway = true;
    logEvent('landing', 3, d.id, { cmd: 'emergency_land' });
    return { ok: true, phase: 'landing' };
  }

  if (cmd === 'pause') {
    d.paused = true;
    d.speedCmd = 0;
    logEvent('delay', 1, d.id, { cmd: 'pause' });
    return { ok: true, phase: d.phase, note: '已暂停（空中悬停）' };
  }

  if (cmd === 'resume') {
    d.paused = false;
    logEvent('takeoff', 1, d.id, { cmd: 'resume' });
    return { ok: true, phase: d.phase, note: '已恢复飞行' };
  }

  if (cmd === 'estop') {
    const apart = d.alt;
    const orphanedId = d.orderId;
    if (orphanedId) {
      d.orderId = null;
      d.taskId = null;
      const o = state.orders.find((x) => x.id === orphanedId);
      if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
        o.status = 'pending';
        o.hold = false;
        o.assignedDrone = null;
        o.reason = '急停迫降·重新排队';
        query(
          'UPDATE delivery_order SET status=?, dispatch_hold=0 WHERE id=? AND status <> ?',
          ['pending', orphanedId, 'delivered']
        ).catch(() => {});
      }
    }
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.paused = false;
    d.phase = 'landing';
    d.landingAlt0 = Math.max(2, apart);
    d.landingDur = Math.max(1.2, apart / 20);
    d.timer = d.landingDur;
    d.landedAway = true;
    logEvent('landing', 3, d.id, { cmd: 'emergency_stop' });
    return { ok: true, phase: 'landing', note: '紧急停止：原地降落' };
  }

  if (cmd === 'reset') {
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.paused = false;
    d.landedAway = false;
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.alt = 0;
    d.phase = 'idle';
    d.stage = null;
    d.payloadLoaded = false;
    d.hatchLocked = true;
    d.taskId = null;
    d.orderId = null;
    d.fromId = null;
    d.toId = null;
    d.from = null;
    d.to = null;
    await query('UPDATE drone SET status=?, current_task_id=NULL WHERE id=?', ['idle', d.id]).catch(() => {});
    logEvent('takeoff', 1, d.id, { cmd: 'fault_reset' });
    return { ok: true, phase: 'idle', note: '故障已复位，回到待命' };
  }

  if (cmd === 'reroute') {
    const ports = [...state.ports.values()].filter((p) => p.role !== 'standby' && p.id !== d.toId);
    const target = ports[Math.floor(Math.random() * ports.length)];
    if (!target) throw new Error('无可切换航线');
    d.from = { lon: d.lon, lat: d.lat };
    d.to = { lon: target.lon, lat: target.lat };
    d.toId = target.id;
    d.legM = haversine(d.from.lat, d.from.lon, d.to.lat, d.to.lon);
    d.prog = 0;
    d.heading = bearing(d.from.lat, d.from.lon, d.to.lat, d.to.lon);
    if (d.phase !== 'manual') d.phase = 'returning';
    logEvent('reroute', 1, d.id, { cmd: 'switch_route', to: target.id });
    return { ok: true, phase: d.phase, note: '航线已切换到 ' + target.id };
  }

  throw new Error('未知指令: ' + cmd);
}

// ---- 运力爽约：注入单机故障 + 3 秒内自动启用预备机体补派 ----
async function injectFault(droneId) {
  let d = droneId ? state.drones.get(droneId) : null;
  if (droneId && !d) throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
  if (!d) {
    d = [...state.drones.values()].find((x) => x.phase === 'enroute' || x.phase === 'loading' || x.phase === 'takeoff') ||
        [...state.drones.values()][0];
  }
  if (!d) throw new Error('无可用测试机体');
  if (d.phase === 'fault' || d._faulting) return { ok: true, faultDrone: d.id, alreadyFaulted: true };
  const orphanedId = d.orderId;
  const title = `机体 ${d.id} 突发故障离线`;
  const detail = orphanedId ? `关联订单 ${orphanedId} 将在 3s 内自动从预备队列补派` : '已锁定为故障停运状态，等待维修复位';
  d._faulting = true;
  try {
    await transaction(async (tx) => {
      await tx("UPDATE drone SET status='fault', current_task_id=NULL WHERE id=?", [d.id]);
      await tx('INSERT INTO event_log (ts,drone_id,task_id,kind,severity,payload) VALUES (?,?,?,?,?,?)', [
        new Date(), d.id, d.taskId, 'drone_fault', 3, JSON.stringify({ title, detail, orderId: orphanedId }),
      ]);
    });
  } finally {
    delete d._faulting;
  }
  d.phase = 'fault';
  d.manual = false;
  d.manualHolder = null;
  d.speedCmd = 0;
  d.orderId = null;
  d.taskId = null;
  pushAlert('critical', 'DRONE_FAULT', title, detail, d.id, orphanedId, false);

  if (orphanedId) {
    const o = state.orders.find((x) => x.id === orphanedId);
    if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
      o.status = 'pending';
      o.hold = true;
      o.assignedDrone = null;
      o.reason = '原机故障·自动补派中';
      query(
        'UPDATE delivery_order SET status=?, dispatch_hold=1 WHERE id=? AND status <> ?',
        ['pending', orphanedId, 'delivered']
      ).catch(() => {});
      setTimeout(async () => {
        try {
          const r = await redispatch(orphanedId);
          pushAlert('info', 'AUTO_RECOVER', `订单 ${orphanedId} 已在 2.2s 完成备选补派`, `由预备运力 ${r.drone} 自动接管航线继续执飞`, r.drone, orphanedId);
        } catch (e) {
          o.reason = '补派挂起·待运力空闲撮合';
          if (o.status === 'pending') await updatePendingControl(o, { hold: false }).catch(() => {});
          pushAlert('warn', 'AUTO_RECOVER_FAIL', `订单 ${orphanedId} 补派挂起`, e.message, null, orphanedId);
        }
      }, 2200);
    }
  }
  return { ok: true, faultDrone: d.id, orphanedOrder: orphanedId || null };
}

// ---- 气象突变熔断：全场停飞返航 + 吊运转陆运 / 农飞顺延 ----
async function setWeatherMeltdown(active, reason = '阵风 8 级超限 · 短时强对流预警') {
  state.weatherMeltdown.active = !!active;
  state.weatherMeltdown.reason = active ? reason : '';
  if (!active) {
    state.weatherMeltdown.landBatches = [];
    for (const o of state.orders) {
      if (o.status === 'weather_postponed') {
        o.status = 'pending';
        o.hold = o.confirmStatus !== 'confirmed';
        o.reason = null;
        await query(
          'UPDATE delivery_order SET status=?, dispatch_hold=? WHERE id=? AND status <> ?',
          ['pending', Number(o.hold), o.id, 'delivered']
        ).catch(() => {});
      }
    }
    pushAlert('info', 'WEATHER_CLEAR', '气象预警解除 · 恢复低空通航', '运力池已重新开放撮合派单');
    return { ok: true, active: false };
  }

  state.weatherMeltdown.startedAt = Date.now();
  let recalled = 0;
  for (const d of state.drones.values()) {
    if (d.phase === 'enroute' || d.phase === 'takeoff' || d.phase === 'loading' || d.phase === 'awaiting_b') {
      if (d.alt > 2) {
        d.toId = d.home.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
        d.phase = 'returning';
        d.stage = 'returning';
      } else {
        d.phase = 'idle';
        d.stage = null;
      }
      d.orderId = null;
      d.taskId = null;
      recalled++;
    }
  }

  const liftAffected = [];
  const agriAffected = [];
  for (const o of state.orders) {
    if (['pending', 'assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
      const svc = o.extra?.serviceType || 'lift';
      o.assignedDrone = null;
      if (svc === 'lift') {
        o.status = 'land_transfer';
        o.landBatch = '班线01 · 立即转运';
        liftAffected.push(o.id);
        await query(
          'UPDATE delivery_order SET status=? WHERE id=? AND status <> ?',
          ['cancelled', o.id, 'delivered']
        ).catch(() => {});
      } else {
        o.status = 'weather_postponed';
        o.reason = '气象顺延·待复飞改期';
        agriAffected.push(o.id);
        await query(
          'UPDATE delivery_order SET status=?, dispatch_hold=1 WHERE id=? AND status <> ?',
          ['pending', o.id, 'delivered']
        ).catch(() => {});
      }
      o.hold = true;
    }
  }
  state.weatherMeltdown.totalAffected = liftAffected.length + agriAffected.length;
  state.weatherMeltdown.landBatches = liftAffected.length
    ? [{ batchNo: '村镇接驳班线 01', departText: '立即转运', total: liftAffected.length, done: 0, remainSec: liftAffected.length * 6, orders: liftAffected }]
    : [];

  pushAlert(
    'critical',
    'WEATHER_MELTDOWN',
    '气象熔断 · 全部低空任务停飞',
    `已安全召回 ${recalled} 架机；${liftAffected.length} 单吊运转为陆运接驳，${agriAffected.length} 单农飞自动顺延`,
    null,
    null
  );
  return { ok: true, active: true, recalled, liftAffected: liftAffected.length, agriAffected: agriAffected.length };
}

// ---- A 岗设备台账：双源建档录入 / 更新档案 / 准入判定 ----
function profileError(field, message, statusCode = 400) {
  return Object.assign(new Error(message), { field, statusCode });
}

function validatedProfileValues(payload) {
  const values = {};
  for (const field of [...Object.keys(profileText), ...Object.keys(profileNumbers)]) {
    if (!Object.hasOwn(payload, field)) continue;
    const raw = payload[field];
    const value = Object.hasOwn(profileNumbers, field) ? profileNumber(raw) : typeof raw === 'string' ? raw.trim() : raw;
    const error = profileFieldError(field, value);
    if (error) throw profileError(field, error);
    values[field] = value;
  }
  if (values.homePort && (!state.ports.has(values.homePort) || state.ports.get(values.homePort).role === 'standby')) {
    throw profileError('homePort', '请选择可用的常驻起降点');
  }
  return values;
}

function flightProfileFields(payload, defaults) {
  const result = {};
  if (payload.weeklySlots != null) {
    const roster = String(payload.weeklySlots).trim();
    if (roster.length > 48 || !parseRoster(roster)) {
      throw profileError('weeklySlots', '排班格式无效，例如「工作日 07:00-19:00」或「全周全天」');
    }
    result.weeklySlots = roster;
  }
  if (payload.airspaceZone != null) {
    const airspace = String(payload.airspaceZone).trim();
    if (airspace.length > 32 || !airspacePorts(airspace, state.ports)) {
      throw profileError('airspaceZone', '请选择有效的空域权限，指定起降点时最多支持 32 字符');
    }
    result.airspaceZone = airspace;
  }
  if (payload.serviceTypes != null) {
    const services = serviceTypes(payload.serviceTypes);
    if (!services) throw profileError('serviceTypes', '请至少选择一项服务类型');
    result.serviceTypes = services.join(',');
  }
  return { ...defaults, ...result };
}

function checkHomePermission(homePort, airspaceZone) {
  const permitted = airspacePorts(airspaceZone, state.ports);
  if (permitted?.size && !permitted.has(homePort)) {
    throw profileError('airspaceZone', `指定空域须包含常驻起降点 ${homePort}`);
  }
}

async function createDroneProfile(payload = {}, opts = {}) {
  const source = opts.source || 'a_manual';
  const values = validatedProfileValues(payload);
  const { pilotName, pilotPhone, model = deviceModels[0].name, radiusKm = 3.5, batteryCycles = 20, ageYears = 0.8 } = values;
  if (!pilotName) throw profileError('pilotName', '请填写飞手姓名');
  if (!pilotPhone) throw profileError('pilotPhone', '请填写飞手联系方式');

  const usablePorts = [...state.ports.values()].filter((port) => port.role !== 'standby');
  const home = state.ports.get(values.homePort) || usablePorts.find((port) => port.id === 'P04') || usablePorts[0];
  if (!home) throw profileError('homePort', '暂无可用的常驻起降点');
  const homePort = home.id;
  const maxPayloadKg = values.maxPayloadKg ?? deviceModels.find((item) => item.name === model)?.payload ?? (model.includes('30') ? 30 : 50);
  const { weeklySlots, airspaceZone, serviceTypes: services } = flightProfileFields(payload, {
    weeklySlots: '周一至周日 07:00-19:00', airspaceZone: '全区适飞走廊', serviceTypes: 'lift,spray,spread',
  });
  checkHomePermission(homePort, airspaceZone);
  const { insuranceExpiry = '', lastMaint = '', preferredRoutes = `${homePort} ↔ 全区骨干航线`, opsDays = 1 } = values;
  const unitCost = values.unitCost ?? (maxPayloadKg >= 45 ? 24 : 18);
  const healthScore = values.healthScore ?? Number(Math.max(55, Math.min(99, 98 - (batteryCycles / 300) * 28)).toFixed(1));
  const lossScore = Number((100 - healthScore).toFixed(1));
  const opsScore = values.opsScore ?? 92;
  const reviewStatus = 'pending';

  const mileageSince = new Date().toISOString();
  const requestedId = values.droneId?.toUpperCase();
  let droneId;
  let sequence = state.drones.size + 1;
  for (;;) {
    droneId = requestedId || `D${String(sequence++).padStart(2, '0')}`;
    if (state.drones.has(droneId) || state.profiles.has(droneId)) {
      if (requestedId) throw profileError('droneId', `无人机编号 ${droneId} 已存在`, 409);
      continue;
    }
    try {
      await transaction(async (tx) => {
        await tx(
          `INSERT INTO drone (id, model, status, battery_pct, battery_cycles, payload_kg, payload_cap_kg, endurance_min, home_vertiport, total_flights, extra)
           VALUES (?, ?, 'idle', 100.0, ?, 0.00, ?, 15, ?, 0, ?)`,
          [droneId, model.replace('DJI ', ''), batteryCycles, maxPayloadKg, homePort, JSON.stringify({ cumDistM: 0, mileageSince })]
        );
        await tx(
          `INSERT INTO drone_profile
           (drone_id,model,max_payload_kg,age_years,weekly_slots,ops_days,battery_cycles,insurance_expiry,last_maint,health_score,loss_score,ops_score,review_status,reject_reason,airspace_zone,radius_km,unit_cost,service_types,pilot_name,pilot_phone,home_port,preferred_routes,source)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [droneId, model, maxPayloadKg, ageYears, weeklySlots, opsDays,
            batteryCycles, insuranceExpiry, lastMaint, healthScore, lossScore, opsScore,
            reviewStatus, '', airspaceZone, radiusKm, unitCost, services,
            pilotName, pilotPhone, homePort, preferredRoutes, source]
        );
      });
      break;
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      if (requestedId) throw profileError('droneId', `无人机编号 ${droneId} 已存在`, 409);
    }
  }

  const prof = {
    droneId,
    model,
    maxPayloadKg,
    ageYears,
    weeklySlots,
    opsDays,
    batteryCycles,
    insuranceExpiry,
    lastMaint,
    healthScore,
    lossScore,
    opsScore,
    reviewStatus,
    rejectReason: '',
    airspaceZone,
    radiusKm,
    unitCost,
    serviceTypes: services,
    pilotName,
    pilotPhone,
    homePort,
    preferredRoutes,
    source,
    totalFlights: 0,
  };
  state.profiles.set(droneId, prof);
  state.drones.set(droneId, {
    id: droneId,
    model,
    home,
    phase: 'idle',
    battery: 100,
    lon: home.lon,
    lat: home.lat,
    alt: 0,
    heading: 0,
    prog: 0,
    timer: 0,
    from: null,
    to: null,
    legM: 0,
    cumDistM: 0,
    mileageSince,
    payloadLoaded: false,
    hatchLocked: true,
    offRoute: false,
    manualHolder: null,
    taskId: null,
    orderId: null,
    dirty: true,
  });

  const srcLabel = source === 'miniapp_pilot' ? '小程序飞手端上报' : 'A岗手动录入';
  pushAlert('info', 'ASSET_PENDING', `${srcLabel}新设备 ${droneId} 待审核`, `飞手 ${pilotName} (${model} · ${maxPayloadKg}kg)，请 A 岗核验准入`, droneId);
  return { ok: true, droneId, profile: prof };
}

const profileColumns = {
  model: 'model', maxPayloadKg: 'max_payload_kg', ageYears: 'age_years', weeklySlots: 'weekly_slots',
  opsDays: 'ops_days', batteryCycles: 'battery_cycles', insuranceExpiry: 'insurance_expiry', lastMaint: 'last_maint',
  healthScore: 'health_score', lossScore: 'loss_score', opsScore: 'ops_score', airspaceZone: 'airspace_zone',
  radiusKm: 'radius_km', unitCost: 'unit_cost', serviceTypes: 'service_types', pilotName: 'pilot_name',
  pilotPhone: 'pilot_phone', homePort: 'home_port', preferredRoutes: 'preferred_routes',
};

async function updateProfile({ droneId: id, ...payload }) {
  if (typeof id !== 'string' || !id.trim()) throw profileError('droneId', '缺少无人机编号');
  const cur = state.profiles.get(id);
  if (!cur) throw profileError('droneId', '设备不存在，请刷新台账', 404);
  const input = flightProfileFields(payload, validatedProfileValues(payload));
  const fields = Object.keys(profileColumns).filter((key) => Object.hasOwn(input, key) && input[key] !== cur[key]);
  if (!fields.length) return { ok: true, profile: cur };

  const changes = Object.fromEntries(fields.map((key) => [key, input[key]]));
  await transaction(async (tx) => {
    if (changes.homePort || changes.airspaceZone) {
      const [stored] = await tx('SELECT home_port, airspace_zone FROM drone_profile WHERE drone_id=? FOR UPDATE', [id]);
      if (!stored) throw profileError('droneId', '设备不存在，请刷新台账', 404);
      checkHomePermission(changes.homePort ?? stored.home_port, changes.airspaceZone ?? stored.airspace_zone);
    }
    const result = await tx(
      `UPDATE drone_profile SET ${fields.map((key) => `${profileColumns[key]}=?`).join(',')} WHERE drone_id=?`,
      [...fields.map((key) => changes[key]), id]
    );
    if (!result.affectedRows) throw profileError('droneId', '设备不存在，请刷新台账', 404);
    const mirrored = {
      ...(changes.model !== undefined ? { model: changes.model.replace('DJI ', '') } : {}),
      ...(changes.maxPayloadKg !== undefined ? { payload_cap_kg: changes.maxPayloadKg } : {}),
      ...(changes.batteryCycles !== undefined ? { battery_cycles: changes.batteryCycles } : {}),
      ...(changes.homePort !== undefined ? { home_vertiport: changes.homePort } : {}),
    };
    const columns = Object.keys(mirrored);
    if (columns.length) {
      await tx(`UPDATE drone SET ${columns.map((column) => `${column}=?`).join(',')} WHERE id=?`, [...Object.values(mirrored), id]);
    }
  });
  const next = { ...(state.profiles.get(id) ?? cur), ...changes };
  state.profiles.set(id, next);
  const d = state.drones.get(id);
  if (d) {
    if (changes.model !== undefined) d.model = changes.model;
    if (changes.homePort !== undefined) d.home = state.ports.get(changes.homePort) ?? d.home;
  }

  return { ok: true, profile: next };
}

async function judgeProfile(droneId, decision, reason, writeReviewAudit) {
  const rejectReason = decision === 'rejected' && typeof reason === 'string' ? reason.trim() : '';
  if (!['approved', 'rejected'].includes(decision)) {
    throw Object.assign(new Error('审核决定只能为通过或驳回'), { statusCode: 400 });
  }
  if (decision === 'rejected' && (!rejectReason || [...rejectReason].length > 120)) {
    throw Object.assign(new Error('请填写 1–120 字的驳回原因'), { statusCode: 400 });
  }
  if (typeof droneId !== 'string' || !state.profiles.has(droneId)) {
    throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
  }
  if (state.profiles.get(droneId)?.reviewStatus === decision) {
    throw Object.assign(new Error(decision === 'approved' ? '该设备已通过准入，无需重复通过' : '该设备当前已处于驳回状态'), { statusCode: 409 });
  }
  if (state.reviewingDrones.has(droneId)) throw dispatchConflict('该设备正在审核');
  state.reviewingDrones.add(droneId);
  try {
    await transaction(async (tx) => {
      const updated = await tx('UPDATE drone_profile SET review_status=?, reject_reason=? WHERE drone_id=?', [decision, rejectReason, droneId]);
      if (!updated.affectedRows) throw Object.assign(new Error('设备档案不存在'), { statusCode: 404 });
      await writeReviewAudit(tx, { decision, rejectReason });
    });
  } finally {
    state.reviewingDrones.delete(droneId);
  }
  const profile = { ...state.profiles.get(droneId), reviewStatus: decision, rejectReason };
  state.profiles.set(droneId, profile);
  if (decision === 'approved') {
    pushAlert('info', 'ASSET_APPROVE', `A岗已准入 ${droneId} (${profile.pilotName || '飞手'})`, '已正式进入 C 岗运力池并参与五约束撮合', droneId);
  } else {
    pushAlert('warn', 'ASSET_REJECT', `A岗驳回 ${droneId} 准入申请`, rejectReason, droneId);
  }
  return { ok: true, profile };
}

function getPilotDevices({ phone = '', droneId = '' } = {}) {
  const all = [...state.profiles.values()];
  const filtered = all.filter((p) => {
    if (droneId && p.droneId === droneId) return true;
    if (phone && p.pilotPhone && p.pilotPhone.includes(phone.trim())) return true;
    return !phone && !droneId && p.source === 'miniapp_pilot';
  });
  return filtered.map((p) => {
    const d = state.drones.get(p.droneId);
    const cycles = Number(p.batteryCycles || 0);
    const canAcceptOrders = p.reviewStatus === 'approved' && !!d && !['fault', 'landed'].includes(d.phase);
    return {
      ...p,
      liveStatus: d?.phase || 'idle',
      battery: d ? Number(d.battery.toFixed(1)) : 100,
      canAcceptOrders,
      eligibilityText:
        p.reviewStatus === 'approved'
          ? (canAcceptOrders ? '已准入 · 可正常接单' : '设备当前停运 · 暂不可接单')
          : p.reviewStatus === 'rejected'
          ? `未通过审核 · 不可接单`
          : '待 A 岗人工审核中 · 暂不可接单',
      maintHint:
        cycles > 180
          ? `电池循环 ${cycles}/300 超 60%，已进入老年机降权名单，建议换电`
          : p.healthScore < 85
          ? '健康分偏低，建议近期安排例行维保'
          : '健康状态良好',
    };
  });
}

function manageZone(action, payload = {}) {
  if (action === 'toggle') {
    const z = state.noflyZones.find((x) => x.id === payload.id);
    if (!z) throw Object.assign(new Error('空域不存在'), { statusCode: 404 });
    z.active = !z.active;
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert(z.active ? 'warn' : 'info', 'GEOFENCE', `${z.name} 已${z.active ? '启用禁飞' : '解除管制'}`, `${z.shape === 'polygon' ? `多边形 ${z.polygon?.length || 0} 顶点` : `半径 ${z.radiusM}m`}，已同步至自动绕飞与手飞告警`);
    return { ok: true, zone: z, zones: state.noflyZones };
  }
  if (action === 'add') {
    let n = 1;
    while (state.noflyZones.some((x) => x.id === 'NFZ-' + String(n).padStart(2, '0'))) n++;
    const id = 'NFZ-' + String(n).padStart(2, '0');
    const name = String(payload.name || '').trim().slice(0, 48) || `自定义禁飞区 ${id}`;

    let z;
    if (Array.isArray(payload.polygon) && payload.polygon.length >= 3) {
      const polygon = payload.polygon
        .map((p) => ({ lon: Number(p.lon), lat: Number(p.lat) }))
        .filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat));
      if (polygon.length < 3) throw Object.assign(new Error('多边形禁飞区至少需要 3 个有效顶点'), { statusCode: 400 });
      const m = polygonMetrics(polygon);
      z = {
        id,
        name,
        shape: 'polygon',
        polygon,
        lon: m.lon,
        lat: m.lat,
        radiusM: m.radiusM,
        areaSqM: m.areaSqM,
        active: true,
        custom: true,
      };
      pushAlert('warn', 'GEOFENCE_ADD', `D岗新增自定义禁飞区 ${z.name}`, `任意多边形 · ${polygon.length} 个顶点 · 约 ${(m.areaSqM / 10000).toFixed(2)} 万㎡`);
    } else {
      const lon = Number(payload.lon);
      const lat = Number(payload.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) throw Object.assign(new Error('空域坐标无效'), { statusCode: 400 });
      z = {
        id,
        name,
        shape: 'circle',
        lon,
        lat,
        radiusM: Math.max(60, Math.min(600, Number(payload.radiusM || 150))),
        active: true,
        custom: true,
      };
      pushAlert('warn', 'GEOFENCE_ADD', `D岗新增临时禁飞区 ${z.name}`, `经纬 ${z.lon.toFixed(4)}, ${z.lat.toFixed(4)} · 半径 ${z.radiusM}m`);
    }
    state.noflyZones.push(z);
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    return { ok: true, zone: z, zones: state.noflyZones };
  }
  if (action === 'update') {
    const z = state.noflyZones.find((x) => x.id === payload.id);
    if (!z) throw Object.assign(new Error('空域不存在'), { statusCode: 404 });
    const name = String(payload.name || '').trim().slice(0, 48);
    if (!name) throw Object.assign(new Error('管控区域名称不能为空'), { statusCode: 400 });
    const oldName = z.name;
    z.name = name;
    if (z.shape !== 'polygon' && payload.radiusM != null && payload.radiusM !== '') {
      const r = Number(payload.radiusM);
      if (!Number.isFinite(r) || r < 60 || r > 600) {
        throw Object.assign(new Error('管控半径需在 60 到 600 米之间'), { statusCode: 400 });
      }
      z.radiusM = Math.round(r);
    }
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert('info', 'GEOFENCE_UPDATE', `D岗更新管控空域 ${z.id}`, `${oldName} → ${z.name}${z.shape === 'polygon' ? '' : `（半径 ${z.radiusM}m）`}`);
    return { ok: true, zone: z, zones: state.noflyZones };
  }
  if (action === 'remove') {
    const target = state.noflyZones.find((x) => x.id === payload.id);
    if (!target) throw Object.assign(new Error('空域不存在'), { statusCode: 404 });
    state.noflyZones = state.noflyZones.filter((x) => x.id !== payload.id);
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert('info', 'GEOFENCE_REMOVE', `D岗移除管控空域 ${target.name}`, `${target.id} 已从空域管控清单删除`);
    return { ok: true, removed: target, zones: state.noflyZones };
  }
  throw Object.assign(new Error('未知空域操作'), { statusCode: 400 });
}

function getLedger() {
  return [...state.profiles.values()].map((p) => {
    const d = state.drones.get(p.droneId);
    const comp = checkProfileCompleteness(p, state.ports);
    return {
      ...p,
      completenessPct: comp.pct,
      missingFields: comp.missing,
      liveStatus: d?.phase || 'idle',
      battery: d ? Number(d.battery.toFixed(1)) : 100,
      cumDistKm: Number((((d?.cumDistM || 0)) / 1000).toFixed(2)),
    };
  });
}

module.exports = {
  start,
  snapshot,
  state,
  setTimeScale,
  setConfirmMode,
  refreshDispatchCostModel,
  confirmOrder,
  addManualOrder,
  releaseOrderHold,
  cancelOrder,
  markPaymentSucceeded,
  scoreForOrder,
  dispatchManual,
  confirmByB,
  switchToAuto,
  createSplitOrder,
  injectFault,
  setWeatherMeltdown,
  createDroneProfile,
  updateProfile,
  judgeProfile,
  getPilotDevices,
  manageZone,
  getLedger,
  droneCommand,
  manualControl,
  injectConflict,
  resolveConflict,
  redispatch,
  injectAbort,
  planSafePath,
  segmentHitsActiveNoFly,
  pointInActiveNoFly,
};


















