const { query } = require('../db');
const { state, pushAlert } = require('./state');

const {
  haversine,
  pointSegDistM,
  pointInPolygon,
  orient2D,
  onSegment2D,
  segmentsIntersect2D,
  segmentHitsPolygon,
  segmentHitsNoFlyZones,
  planSafePath: planPath,
} = require('../../shared/nofly_path.mjs');

function bearing(la1, lo1, la2, lo2) {
  const p = Math.PI / 180;
  const y = Math.sin((lo2 - lo1) * p) * Math.cos(la2 * p);
  const x = Math.cos(la1 * p) * Math.sin(la2 * p) - Math.sin(la1 * p) * Math.cos(la2 * p) * Math.cos((lo2 - lo1) * p);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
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

function segmentHitsActiveNoFly(la1, lo1, la2, lo2, ignoreZoneId) {
  return segmentHitsNoFlyZones(state.noflyZones, la1, lo1, la2, lo2, ignoreZoneId);
}

function pointInActiveNoFly(lat, lon) {
  return segmentHitsActiveNoFly(lat, lon, lat, lon);
}

function planSafePath(fromPt, toPt, opts) {
  return planPath(fromPt, toPt, state.noflyZones, opts);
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
  const originPort = d.parkPort || d.home;
  const startPos = { lon: d.lon, lat: d.lat };
  if (d.stage === 'to_dest') {
    return { mode: 'to_dest', from: startPos, to: dest, fromId: order.from_port, toId: order.to_port, payloadLoaded: true, order };
  }
  const alreadyAtPickup = pickup && haversine(d.lat, d.lon, pickup.lat, pickup.lon) <= 40;
  if (pickup && !alreadyAtPickup && pickup.id !== dest.id) {
    return { mode: 'to_pickup', from: startPos, to: pickup, fromId: originPort?.id || d.home?.id || null, toId: pickup.id, payloadLoaded: false, order };
  }
  return { mode: 'to_dest', from: startPos, to: dest, fromId: pickup?.id || originPort?.id || d.home?.id || null, toId: dest.id, payloadLoaded: true, order };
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
