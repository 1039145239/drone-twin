/**
 * 手动操控固定航线三维几何与视觉辅助纯计算模块。
 * 无 Three.js / DOM 依赖，便于独立回归测试并保证垂直降落与绕飞折角均不出现法线翻转或 NaN。
 */

function normalize3(x, y, z) {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-8) return { x: 0, y: 1, z: 0 };
  return { x: x / len, y: y / len, z: z / len };
}

function cross3(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function dot3(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/** 去除重合采样点并计算三维累计弧长与水平投影长度。 */
export function computePolylineArcLengths(rawPoints) {
  const points = [];
  const distances = [];
  let totalLength = 0;
  let horizontalLength = 0;

  for (const pt of rawPoints || []) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
    if (points.length === 0) {
      points.push({ x: pt.x, y: pt.y, z: pt.z });
      distances.push(0);
      continue;
    }
    const prev = points[points.length - 1];
    const dx = pt.x - prev.x;
    const dy = pt.y - prev.y;
    const dz = pt.z - prev.z;
    const segLen = Math.hypot(dx, dy, dz);
    if (segLen <= 1e-4) continue;
    totalLength += segLen;
    horizontalLength += Math.hypot(dx, dz);
    points.push({ x: pt.x, y: pt.y, z: pt.z });
    distances.push(totalLength);
  }

  return { points, distances, totalLength, horizontalLength };
}

/**
 * 为三维折线生成平行传输（Bishop）正交标架，避免 Three.js TubeGeometry 在折角和纯垂直航段出现扭曲翻转。
 */
export function computeParallelTransportFrames(points) {
  const n = points.length;
  if (n < 2) return { tangents: [], normals: [], binormals: [] };

  const segDirs = [];
  for (let i = 0; i < n - 1; i++) {
    segDirs.push(
      normalize3(
        points[i + 1].x - points[i].x,
        points[i + 1].y - points[i].y,
        points[i + 1].z - points[i].z
      )
    );
  }

  const tangents = new Array(n);
  tangents[0] = segDirs[0];
  tangents[n - 1] = segDirs[n - 2];
  for (let i = 1; i < n - 1; i++) {
    const a = segDirs[i - 1];
    const b = segDirs[i];
    const sx = a.x + b.x;
    const sy = a.y + b.y;
    const sz = a.z + b.z;
    tangents[i] = Math.hypot(sx, sy, sz) > 1e-5 ? normalize3(sx, sy, sz) : b;
  }

  const normals = new Array(n);
  const binormals = new Array(n);

  const t0 = tangents[0];
  const ref = Math.abs(t0.y) > 0.92 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
  const b0 = normalize3(
    cross3(t0, ref).x,
    cross3(t0, ref).y,
    cross3(t0, ref).z
  );
  const n0Raw = cross3(b0, t0);
  normals[0] = normalize3(n0Raw.x, n0Raw.y, n0Raw.z);
  binormals[0] = b0;

  for (let i = 1; i < n; i++) {
    const prevT = tangents[i - 1];
    const curT = tangents[i];
    const prevN = normals[i - 1];
    const dotT = Math.max(-1, Math.min(1, dot3(prevT, curT)));

    let curN;
    if (dotT > 0.99999) {
      curN = prevN;
    } else {
      const axis = cross3(prevT, curT);
      const axisLen = Math.hypot(axis.x, axis.y, axis.z);
      if (axisLen < 1e-6) {
        curN = prevN;
      } else {
        const ax = axis.x / axisLen;
        const ay = axis.y / axisLen;
        const az = axis.z / axisLen;
        const angle = Math.acos(dotT);
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);
        const kDotN = ax * prevN.x + ay * prevN.y + az * prevN.z;
        const kCrossN = cross3({ x: ax, y: ay, z: az }, prevN);
        curN = normalize3(
          prevN.x * cosA + kCrossN.x * sinA + ax * kDotN * (1 - cosA),
          prevN.y * cosA + kCrossN.y * sinA + ay * kDotN * (1 - cosA),
          prevN.z * cosA + kCrossN.z * sinA + az * kDotN * (1 - cosA)
        );
      }
    }

    // 施密特正交化消除累计浮点误差
    const proj = dot3(curN, curT);
    const orthoN = normalize3(
      curN.x - curT.x * proj,
      curN.y - curT.y * proj,
      curN.z - curT.z * proj
    );
    const curBRaw = cross3(curT, orthoN);
    normals[i] = orthoN;
    binormals[i] = normalize3(curBRaw.x, curBRaw.y, curBRaw.z);
  }

  return { tangents, normals, binormals };
}

/** 根据航线长度自适应虚线周期与方向流光波长，短航段与长走廊都能清晰呈现节奏感。 */
export function computeRouteDashMetrics(totalLength) {
  const len = Math.max(0.001, Number(totalLength) || 0);
  const cycles = Math.max(2, Math.round(len / 34));
  const dashPeriod = len / cycles;
  const wavePeriod = Math.max(96, Math.min(220, len * 0.42));
  const waveSpeed = Math.max(54, Math.min(115, wavePeriod * 0.56));
  return { dashPeriod, wavePeriod, waveSpeed };
}

/** 沿弧长均匀采样 3D 方向箭头（>>>）摆放点，箭头朝向严格对齐当前目标飞行方向。 */
export function sampleChevronPlacements(points, distances, totalLength, { spacing = 78, endMargin = 26 } = {}) {
  if (!points || points.length < 2 || totalLength < 36) return [];

  const usable = totalLength - endMargin * 2;
  if (usable <= 8) {
    return [samplePointAtDistance(points, distances, totalLength * 0.5)];
  }

  const count = Math.max(1, Math.min(36, Math.floor(usable / spacing) + 1));
  const step = count === 1 ? 0 : usable / (count - 1);
  const out = [];

  for (let i = 0; i < count; i++) {
    const targetDist = count === 1 ? totalLength * 0.5 : endMargin + i * step;
    const sample = samplePointAtDistance(points, distances, targetDist);
    if (sample) out.push(sample);
  }
  return out;
}

function samplePointAtDistance(points, distances, targetDist) {
  let seg = 0;
  while (seg < distances.length - 2 && distances[seg + 1] < targetDist) {
    seg++;
  }
  const d0 = distances[seg];
  const d1 = distances[seg + 1];
  const span = Math.max(1e-6, d1 - d0);
  const alpha = Math.max(0, Math.min(1, (targetDist - d0) / span));

  const a = points[seg];
  const b = points[seg + 1];
  const pos = {
    x: a.x + (b.x - a.x) * alpha,
    y: a.y + (b.y - a.y) * alpha,
    z: a.z + (b.z - a.z) * alpha,
  };
  const tangent = normalize3(b.x - a.x, b.y - a.y, b.z - a.z);
  const worldUp = Math.abs(tangent.y) > 0.92 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
  const rightRaw = cross3(tangent, worldUp);
  const right = normalize3(rightRaw.x, rightRaw.y, rightRaw.z);
  const upRaw = cross3(right, tangent);
  const up = normalize3(upRaw.x, upRaw.y, upRaw.z);
  return { pos, tangent, right, up, distance: targetDist };
}

/** 找出绕飞禁飞区时的中间折角点在三维剖面上的位置与弧长。 */
export function findDetourCornerPoints(profilePoints, distances, waypoints) {
  if (!Array.isArray(waypoints) || waypoints.length <= 2 || !profilePoints?.length) return [];
  const corners = [];
  for (let w = 1; w < waypoints.length - 1; w++) {
    const wp = waypoints[w];
    let bestIdx = -1;
    let bestDistSq = Infinity;
    for (let i = 1; i < profilePoints.length - 1; i++) {
      const dx = profilePoints[i].x - wp.x;
      const dz = profilePoints[i].z - wp.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1 && bestDistSq <= 400) {
      corners.push({
        pos: profilePoints[bestIdx],
        distance: distances[bestIdx] ?? 0,
      });
    }
  }
  return corners;
}

/** 将无人机当前水平位置投影到三维航线折线上，返回对应的累计弧长（米），用于已飞/待飞航段实时平滑切分。 */
export function projectPointOntoPolylineDistance(pos, points, distances) {
  if (!pos || !points || points.length < 2 || !distances?.length) return 0;
  let bestDistSq = Infinity;
  let bestArc = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dz * dz;
    const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((pos.x - a.x) * dx + (pos.z - a.z) * dz) / lenSq)) : 0;
    const px = a.x + dx * t;
    const pz = a.z + dz * t;
    const distSq = (pos.x - px) * (pos.x - px) + (pos.z - pz) * (pos.z - pz);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestArc = distances[i] + (distances[i + 1] - distances[i]) * t;
    }
  }
  return bestArc;
}

function evalCatmullRomCentripetal(p0, p1, p2, p3, u) {
  const distPow = (a, b) => Math.max(1e-4, Math.pow(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z), 0.5));
  const t0 = 0;
  const t1 = t0 + distPow(p0, p1);
  const t2 = t1 + distPow(p1, p2);
  const t3 = t2 + distPow(p2, p3);
  const t = t1 + (t2 - t1) * u;

  const lerp3 = (a, b, ta, tb) => {
    const f = (t - ta) / Math.max(1e-6, tb - ta);
    return {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      z: a.z + (b.z - a.z) * f,
    };
  };

  const a1 = lerp3(p0, p1, t0, t1);
  const a2 = lerp3(p1, p2, t1, t2);
  const a3 = lerp3(p2, p3, t2, t3);
  const b1 = lerp3(a1, a2, t0, t2);
  const b2 = lerp3(a2, a3, t1, t3);
  return lerp3(b1, b2, t1, t2);
}

function resamplePolylineUniform(points, distances, totalLength, count) {
  const out = [];
  const lastIdx = points.length - 1;
  let seg = 0;
  for (let i = 0; i <= count; i++) {
    const targetDist = (i / count) * totalLength;
    while (seg < lastIdx - 1 && distances[seg + 1] < targetDist) seg++;
    const d0 = distances[seg];
    const d1 = distances[seg + 1];
    const alpha = Math.max(0, Math.min(1, (targetDist - d0) / Math.max(1e-6, d1 - d0)));
    const a = points[seg];
    const b = points[seg + 1];
    out.push({
      x: a.x + (b.x - a.x) * alpha,
      y: a.y + (b.y - a.y) * alpha,
      z: a.z + (b.z - a.z) * alpha,
    });
  }
  out[0] = { ...points[0] };
  out[out.length - 1] = { ...points[lastIdx] };
  return out;
}

/**
 * 将原始三维折线平滑为 C1 连续的航空弧线：
 * 1. 严格固定起终点；
 * 2. 对绕飞折角做受控圆角（Chaikin 切角，最大内缩受步长约束，不侵入禁飞区安全裕度）；
 * 3. 在满足地形净空的前提下做宽核高程滤波，消除起降膝角与山脊折点；
 * 4. 以向心 Catmull-Rom 三次样条高密度重采样，确保远景与近距 FPV 均顺滑无生硬折段。
 */
export function smoothRouteCurvePoints(
  rawPoints,
  groundAt = null,
  {
    sampleStepM = 5.5,
    minSamples = 32,
    maxSamples = 260,
    controlStepM = 24,
    cornerFilletPasses = 2,
    elevationPasses = 64,
    minClearance = 18,
    lateralArcM = 0,
  } = {}
) {
  const base = computePolylineArcLengths(rawPoints);
  if (base.points.length < 2 || base.totalLength <= 1e-3) return base.points;

  const startFixed = { ...base.points[0] };
  const endFixed = { ...base.points[base.points.length - 1] };

  // 纯垂直起降段不做水平弯折，仅做平滑细分
  if (base.horizontalLength < 2.0) {
    const steps = Math.max(8, Math.min(32, Math.ceil(base.totalLength / 4)));
    const vert = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      vert.push({
        x: startFixed.x + (endFixed.x - startFixed.x) * t,
        y: startFixed.y + (endFixed.y - startFixed.y) * t,
        z: startFixed.z + (endFixed.z - startFixed.z) * t,
      });
    }
    return vert;
  }

  // 1) 构建适当间距的控制折线（避免过密控制点抑制圆角，又限制最大内缩距离）
  const ctrlCount = Math.max(6, Math.min(84, Math.round(base.totalLength / controlStepM)));
  let ctrl = resamplePolylineUniform(base.points, base.distances, base.totalLength, ctrlCount);

  // 2) 可选柔和侧向自然飞行弧度（与后端直飞弧线一致，消除笔直僵硬感）
  if (Math.abs(lateralArcM) > 0.1) {
    const dx = endFixed.x - startFixed.x;
    const dz = endFixed.z - startFixed.z;
    const hLen = Math.hypot(dx, dz) || 1;
    const rx = -dz / hLen;
    const rz = dx / hLen;
    const last = ctrl.length - 1;
    for (let i = 1; i < last; i++) {
      const t = i / last;
      const shift = Math.sin(Math.PI * t) * lateralArcM;
      ctrl[i].x += rx * shift;
      ctrl[i].z += rz * shift;
    }
  }

  // 3) 端点固定的受控 Chaikin 圆角，将绕飞 V 形折角转为顺滑压弯弧线
  for (let pass = 0; pass < cornerFilletPasses; pass++) {
    if (ctrl.length < 3) break;
    const next = [startFixed];
    for (let i = 0; i < ctrl.length - 1; i++) {
      const a = ctrl[i];
      const b = ctrl[i + 1];
      if (i > 0) {
        next.push({
          x: a.x * 0.75 + b.x * 0.25,
          y: a.y * 0.75 + b.y * 0.25,
          z: a.z * 0.75 + b.z * 0.25,
        });
      }
      if (i < ctrl.length - 2) {
        next.push({
          x: a.x * 0.25 + b.x * 0.75,
          y: a.y * 0.25 + b.y * 0.75,
          z: a.z * 0.25 + b.z * 0.75,
        });
      }
    }
    next.push(endFixed);
    ctrl = next;
  }

  // 4) 宽核高程平滑（严格保证不穿模且起终点高度精准衔接）
  const ctrlLast = ctrl.length - 1;
  const floors = new Float64Array(ctrl.length);
  for (let i = 1; i < ctrlLast; i++) {
    const t = i / ctrlLast;
    const edgeRamp = Math.sin(Math.PI * t);
    const ground = typeof groundAt === 'function' ? groundAt(ctrl[i].x, ctrl[i].z) : -Infinity;
    floors[i] = Number.isFinite(ground) ? ground + Math.max(4, minClearance * Math.min(1, edgeRamp * 2.2)) : -Infinity;
    if (ctrl[i].y < floors[i]) ctrl[i].y = floors[i];
  }
  for (let pass = 0; pass < elevationPasses; pass++) {
    const ys = ctrl.map((p) => p.y);
    for (let i = 1; i < ctrlLast; i++) {
      const smoothed = (ys[i - 1] + 2 * ys[i] + ys[i + 1]) * 0.25;
      ctrl[i].y = Math.max(floors[i], smoothed);
    }
  }
  ctrl[0] = startFixed;
  ctrl[ctrlLast] = endFixed;

  // 5) 向心 Catmull-Rom 三次样条高密度重采样（端点采用线性外推幽灵控制点，消除起终点切线突变）
  const dense = [];
  const ctrlArc = computePolylineArcLengths(ctrl);
  const segCount = ctrlArc.points.length - 1;
  const targetSamples = Math.max(minSamples, Math.min(maxSamples, Math.round(ctrlArc.totalLength / sampleStepM)));
  const cPts = ctrlArc.points;

  for (let s = 0; s < segCount; s++) {
    const p1 = cPts[s];
    const p2 = cPts[s + 1];
    const p0 = s > 0
      ? cPts[s - 1]
      : { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y, z: 2 * p1.z - p2.z };
    const p3 = s < segCount - 1
      ? cPts[s + 2]
      : { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y, z: 2 * p2.z - p1.z };
    const segLen = ctrlArc.distances[s + 1] - ctrlArc.distances[s];
    const subSteps = Math.max(1, Math.round((segLen / Math.max(1e-4, ctrlArc.totalLength)) * targetSamples));
    for (let k = 0; k < subSteps; k++) {
      dense.push(evalCatmullRomCentripetal(p0, p1, p2, p3, k / subSteps));
    }
  }
  dense.push(endFixed);
  dense[0] = startFixed;

  // 6) 细采样点轻度防穿模与收口平滑，消除悬崖地形边缘折角
  if (typeof groundAt === 'function' && dense.length > 3) {
    const dLast = dense.length - 1;
    const dFloors = new Float64Array(dense.length);
    for (let i = 1; i < dLast; i++) {
      dFloors[i] = groundAt(dense[i].x, dense[i].z) + 3.0;
      if (dense[i].y < dFloors[i]) dense[i].y = dFloors[i];
    }
    for (let pass = 0; pass < 12; pass++) {
      const ys = dense.map((p) => p.y);
      for (let i = 1; i < dLast; i++) {
        dense[i].y = Math.max(dFloors[i], (ys[i - 1] + 2 * ys[i] + ys[i + 1]) * 0.25);
      }
    }
  }
  return dense;
}
