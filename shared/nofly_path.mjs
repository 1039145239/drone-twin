function haversine(la1, lo1, la2, lo2) {
  const R = 6371000, p = Math.PI / 180;
  const dLa = (la2 - la1) * p, dLo = (lo2 - lo1) * p;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * p) * Math.cos(la2 * p) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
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

function segmentHitsNoFlyZones(zones, la1, lo1, la2, lo2, ignoreZoneId = null) {
  for (const z of zones) {
    if (!z.active || (ignoreZoneId && z.id === ignoreZoneId)) continue;
    if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
      if (segmentHitsPolygon(z, la1, lo1, la2, lo2)) return z;
      continue;
    }
    if (pointSegDistM(z.lat, z.lon, la1, lo1, la2, lo2) <= z.radiusM) return z;
  }
  return null;
}

/**
 * 为自动飞行规划绕飞活跃禁飞区（圆形与任意多边形）的最短无碰撞航点列。
 * - 若起点（非中途迫切逃逸场景）或终点本身落入禁飞区，则返回 blocked=true。
 * - 若直线无遮挡则直接返回 2 点直飞；若被遮挡则在各禁飞区外扩包络顶点上构建可见图并求最短路。
 */
function planSafePath(fromPt, toPt, zones, opts = {}) {
  const segmentHitsActiveNoFly = (la1, lo1, la2, lo2, ignoreZoneId) => segmentHitsNoFlyZones(zones, la1, lo1, la2, lo2, ignoreZoneId);
  const pointInActiveNoFly = (lat, lon) => segmentHitsActiveNoFly(lat, lon, lat, lon);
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

  for (const z of zones) {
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

export {
  haversine,
  pointSegDistM,
  pointInPolygon,
  orient2D,
  onSegment2D,
  segmentsIntersect2D,
  segmentHitsPolygon,
  segmentHitsNoFlyZones,
  planSafePath,
};
