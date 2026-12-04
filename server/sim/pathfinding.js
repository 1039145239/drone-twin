const { query } = require('../db');
const { state, pushAlert } = require('./state');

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

function serializeZoneRow(z) {
  const isPoly = z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3;
  const geometry = isPoly
    ? z.polygon.map((p) => ({ lon: Number(p.lon), lat: Number(p.lat) }))
    : { shape: 'circle', lon: Number(z.lon), lat: Number(z.lat), radiusM: Number(z.radiusM || 150) };
  const altMinM = Number.isFinite(Number(z.altMinM)) ? Math.round(Number(z.altMinM)) : 0;
  const altMaxM = Number.isFinite(Number(z.altMaxM)) ? Math.round(Number(z.altMaxM)) : 300;
  const extra = {
    shape: isPoly ? 'polygon' : 'circle',
    lon: Number(z.lon),
    lat: Number(z.lat),
    radiusM: Number(z.radiusM || 150),
    ...(z.areaSqM != null ? { areaSqM: Number(z.areaSqM) } : {}),
    active: Boolean(z.active),
    custom: Boolean(z.custom),
    visible: true,
  };
  return [z.id, z.name, JSON.stringify(geometry), altMinM, altMaxM, JSON.stringify(extra)];
}

async function upsertZoneRow(z) {
  await query(
    `INSERT INTO zone (id, name, kind, geometry, alt_min_m, alt_max_m, extra)
     VALUES (?, ?, 'no_fly', ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       name = VALUES(name),
       kind = VALUES(kind),
       geometry = VALUES(geometry),
       alt_min_m = VALUES(alt_min_m),
       alt_max_m = VALUES(alt_max_m),
       extra = VALUES(extra)`,
    serializeZoneRow(z)
  );
}

async function manageZone(action, payload = {}, opts = {}) {
  const persist = opts.persist !== false;
  if (action === 'toggle') {
    const z = state.noflyZones.find((x) => x.id === payload.id);
    if (!z) throw Object.assign(new Error('空域不存在'), { statusCode: 404 });
    const nextActive = !z.active;
    if (persist) await upsertZoneRow({ ...z, active: nextActive });
    z.active = nextActive;
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert(z.active ? 'warn' : 'info', 'GEOFENCE', `${z.name} 已${z.active ? '启用禁飞' : '解除管制'}`, `${z.shape === 'polygon' ? `多边形 ${z.polygon?.length || 0} 顶点` : `半径 ${z.radiusM}m`}，已同步至自动绕飞与手飞告警`);
    return { ok: true, zone: z, zones: state.noflyZones };
  }
  if (action === 'add') {
    const existingIds = new Set(state.noflyZones.map((x) => x.id));
    if (persist) {
      const rows = await query('SELECT id FROM zone');
      for (const r of rows) existingIds.add(r.id);
    }
    let n = 1;
    while (existingIds.has('NFZ-' + String(n).padStart(2, '0'))) n++;
    const id = 'NFZ-' + String(n).padStart(2, '0');
    const name = String(payload.name || '').trim().slice(0, 48) || `自定义禁飞区 ${id}`;
    const altMinM = Number.isFinite(Number(payload.altMinM)) ? Math.round(Number(payload.altMinM)) : 0;
    const altMaxM = Number.isFinite(Number(payload.altMaxM)) ? Math.round(Number(payload.altMaxM)) : 300;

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
        altMinM,
        altMaxM,
        active: true,
        custom: true,
      };
      if (persist) await upsertZoneRow(z);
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
        altMinM,
        altMaxM,
        active: true,
        custom: true,
      };
      if (persist) await upsertZoneRow(z);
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
    let nextRadiusM = z.radiusM;
    if (z.shape !== 'polygon' && payload.radiusM != null && payload.radiusM !== '') {
      const r = Number(payload.radiusM);
      if (!Number.isFinite(r) || r < 60 || r > 600) {
        throw Object.assign(new Error('管控半径需在 60 到 600 米之间'), { statusCode: 400 });
      }
      nextRadiusM = Math.round(r);
    }
    if (persist) await upsertZoneRow({ ...z, name, radiusM: nextRadiusM });
    const oldName = z.name;
    z.name = name;
    z.radiusM = nextRadiusM;
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert('info', 'GEOFENCE_UPDATE', `D岗更新管控空域 ${z.id}`, `${oldName} → ${z.name}${z.shape === 'polygon' ? '' : `（半径 ${z.radiusM}m）`}`);
    return { ok: true, zone: z, zones: state.noflyZones };
  }
  if (action === 'remove') {
    const target = state.noflyZones.find((x) => x.id === payload.id);
    if (!target) throw Object.assign(new Error('空域不存在'), { statusCode: 404 });
    if (persist) await query("DELETE FROM zone WHERE id=? AND kind='no_fly'", [payload.id]);
    state.noflyZones = state.noflyZones.filter((x) => x.id !== payload.id);
    state.nfzVersion = (state.nfzVersion || 0) + 1;
    pushAlert('info', 'GEOFENCE_REMOVE', `D岗移除管控空域 ${target.name}`, `${target.id} 已从空域管控清单删除`);
    return { ok: true, removed: target, zones: state.noflyZones };
  }
  throw Object.assign(new Error('未知空域操作'), { statusCode: 400 });
}

module.exports = {
  haversine,
  bearing,
  pointSegDistM,
  pointInPolygon,
  orient2D,
  onSegment2D,
  segmentsIntersect2D,
  segmentHitsPolygon,
  polygonMetrics,
  segmentHitsActiveNoFly,
  pointInActiveNoFly,
  planSafePath,
  smoothstep01,
  slewAngleDeg,
  clearManualNfzState,
  legPoint,
  setupLeg,
  legAlt,
  nextWaypointsForTakeoff,
  serializeZoneRow,
  upsertZoneRow,
  manageZone,
};
