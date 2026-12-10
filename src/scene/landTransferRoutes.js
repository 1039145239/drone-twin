import * as THREE from 'three';

/**
 * 彭城坝气象熔断 · 地面沿公路橙色陆运路线可视化（3D 贴地流光公路带 + 接驳车脉冲）
 *
 * 依据彭城坝实景卫星底图村道与 G212 沿江公路走向，定义相邻起降点间的公路折线拓扑图。
 * 气象熔断激活时：
 *   - 若有受影响转陆运订单，沿公路路网用 Dijkstra 精准高亮对应起终点的橙色陆运线；
 *   - 若当前暂无订单，高亮彭城坝主干村道接驳环线。
 */

// 相邻站点之间的公路折点（[lon, lat]，贴合彭城坝江岸道路与村道走向）
const ROAD_SEGMENTS = [
  {
    a: 'P03',
    b: 'P04',
    via: [
      [106.01610, 31.46405],
      [106.01480, 31.46422],
    ],
  },
  {
    a: 'P04',
    b: 'P05',
    via: [
      [106.01245, 31.46605],
      [106.01120, 31.46765],
      [106.01035, 31.46860],
    ],
  },
  {
    a: 'P04',
    b: 'P06',
    via: [
      [106.01105, 31.46465],
      [106.00855, 31.46515],
      [106.00690, 31.46575],
    ],
  },
  {
    a: 'P05',
    b: 'P06',
    via: [
      [106.00815, 31.46825],
      [106.00685, 31.46730],
    ],
  },
  {
    a: 'P06',
    b: 'P07',
    via: [
      [106.00440, 31.46745],
      [106.00310, 31.46890],
    ],
  },
  {
    a: 'P07',
    b: 'P08',
    via: [
      [106.00110, 31.47225],
      [106.00045, 31.47415],
    ],
  },
  {
    a: 'P08',
    b: 'P09',
    via: [
      [106.00080, 31.47790],
      [106.00225, 31.47985],
    ],
  },
  {
    a: 'P09',
    b: 'P02',
    via: [
      [106.00585, 31.48105],
      [106.00795, 31.48045],
    ],
  },
  {
    a: 'P02',
    b: 'P01',
    via: [
      [106.01095, 31.47895],
      [106.01175, 31.47815],
    ],
  },
  {
    a: 'P01',
    b: 'P05',
    via: [
      [106.01165, 31.47510],
      [106.01090, 31.47260],
      [106.01020, 31.47085],
    ],
  },
  {
    a: 'P05',
    b: 'P07',
    via: [
      [106.00720, 31.46970],
      [106.00450, 31.47005],
    ],
  },
  {
    a: 'P01',
    b: 'P03',
    via: [
      [106.01455, 31.47455],
      [106.01685, 31.47120],
      [106.01765, 31.46750],
    ],
  },
  {
    a: 'P07',
    b: 'P10',
    via: [[105.99990, 31.47185]],
  },
  {
    a: 'P08',
    b: 'P10',
    via: [[105.99895, 31.47465]],
  },
];

const LAND_RIBBON_VERT = /* glsl */ `
  attribute float aDist;
  attribute float aAcross;
  varying float vDist;
  varying float vAcross;
  void main() {
    vDist = aDist;
    vAcross = aAcross;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const LAND_RIBBON_FRAG = /* glsl */ `
  uniform float uTime;
  varying float vDist;
  varying float vAcross;

  void main() {
    float edge = abs(vAcross);
    // 两侧亮橙边缘 + 中央高光流光芯
    float core = 1.0 - smoothstep(0.0, 0.52, edge);
    float rim = smoothstep(0.60, 0.82, edge) * (1.0 - smoothstep(0.84, 1.0, edge));
    float soft = 1.0 - smoothstep(0.35, 1.0, edge);

    // 沿公路前向流动的橙色脉冲能量波与 V 形方向流光
    float chevronPhase = fract((vDist - uTime * 78.0) / 48.0 + edge * 0.24);
    float chevron = smoothstep(0.55, 0.85, chevronPhase) * (1.0 - smoothstep(0.88, 1.0, chevronPhase));
    float pulse = 0.78 + 0.22 * sin(uTime * 3.4 - vDist * 0.045);

    vec3 deepOrange = vec3(1.0, 0.42, 0.06);
    vec3 neonAmber = vec3(1.0, 0.76, 0.24);
    vec3 hotCore = vec3(1.0, 0.94, 0.76);

    vec3 col = mix(deepOrange, neonAmber, core * 0.65 + rim * 0.75);
    col = mix(col, hotCore, chevron * core * 0.85);

    float alpha = clamp((soft * 0.62 + rim * 0.82 + chevron * core * 0.75) * pulse, 0.0, 0.94);
    if (alpha < 0.02) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

function geoDistM(lon1, lat1, lon2, lat2) {
  const cosLat = Math.cos((((lat1 + lat2) * 0.5) * Math.PI) / 180);
  return Math.hypot((lon2 - lon1) * 111320 * cosLat, (lat2 - lat1) * 110574);
}

function buildTerrainRibbon(worldPts, groundAt, halfWidth = 4.6) {
  const n = worldPts.length;
  const positions = new Float32Array(n * 2 * 3);
  const across = new Float32Array(n * 2);
  const dists = new Float32Array(n * 2);
  const indices = [];

  let cum = 0;
  for (let i = 0; i < n; i++) {
    const cur = worldPts[i];
    if (i > 0) cum += Math.hypot(cur.x - worldPts[i - 1].x, cur.z - worldPts[i - 1].z);
    const prev = worldPts[Math.max(0, i - 1)];
    const next = worldPts[Math.min(n - 1, i + 1)];
    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    const rx = -tz;
    const rz = tx;

    const lx = cur.x - rx * halfWidth;
    const lz = cur.z - rz * halfWidth;
    const ly = groundAt(lx, lz) + 1.55;

    const rxp = cur.x + rx * halfWidth;
    const rzp = cur.z + rz * halfWidth;
    const ry = groundAt(rxp, rzp) + 1.55;

    const vi = i * 2;
    positions[vi * 3] = lx;
    positions[vi * 3 + 1] = ly;
    positions[vi * 3 + 2] = lz;
    across[vi] = -1;
    dists[vi] = cum;

    positions[(vi + 1) * 3] = rxp;
    positions[(vi + 1) * 3 + 1] = ry;
    positions[(vi + 1) * 3 + 2] = rzp;
    across[vi + 1] = 1;
    dists[vi + 1] = cum;

    if (i < n - 1) {
      const a = vi;
      const b = vi + 1;
      const c = vi + 2;
      const d = vi + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aAcross', new THREE.BufferAttribute(across, 1));
  geo.setAttribute('aDist', new THREE.BufferAttribute(dists, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return { geo, totalLen: cum };
}

function sampleSmoothGeoPolyline(lonLatPts, terrain, stepM = 18) {
  const projected = lonLatPts.map(([lon, lat]) => {
    const p = terrain.project(lon, lat);
    return new THREE.Vector3(p.x, terrain.sampleHeight(p.x, p.z) + 1.6, p.z);
  });
  if (projected.length < 2) return projected;
  const curve = new THREE.CatmullRomCurve3(projected, false, 'centripetal', 0.45);
  const approxLen = curve.getLength();
  const count = Math.max(12, Math.min(220, Math.ceil(approxLen / stepM)));
  const out = [];
  for (let i = 0; i <= count; i++) {
    const pt = curve.getPoint(i / count);
    pt.y = terrain.sampleHeight(pt.x, pt.z) + 1.6;
    out.push(pt);
  }
  return out;
}

export function createLandTransferRoutes(scene, vertiports, terrain) {
  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  const portMap = new Map((vertiports || []).map((p) => [p.id, p]));
  const adj = new Map();
  const edgeMap = new Map();

  for (const seg of ROAD_SEGMENTS) {
    const pa = portMap.get(seg.a);
    const pb = portMap.get(seg.b);
    if (!pa || !pb) continue;
    const pts = [[Number(pa.lon), Number(pa.lat)], ...(seg.via || []), [Number(pb.lon), Number(pb.lat)]];
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
      len += geoDistM(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    }
    const key = seg.a < seg.b ? `${seg.a}|${seg.b}` : `${seg.b}|${seg.a}`;
    edgeMap.set(key, { key, a: seg.a, b: seg.b, pts, len });
    if (!adj.has(seg.a)) adj.set(seg.a, []);
    if (!adj.has(seg.b)) adj.set(seg.b, []);
    adj.get(seg.a).push({ to: seg.b, len, key, reverse: false });
    adj.get(seg.b).push({ to: seg.a, len, key, reverse: true });
  }

  function findRoadPath(fromId, toId) {
    if (!adj.has(fromId) || !adj.has(toId) || fromId === toId) return null;
    const dist = new Map([[fromId, 0]]);
    const prev = new Map();
    const visited = new Set();
    while (true) {
      let u = null;
      let best = Infinity;
      for (const [node, d] of dist.entries()) {
        if (!visited.has(node) && d < best) {
          best = d;
          u = node;
        }
      }
      if (!u || u === toId) break;
      visited.add(u);
      for (const e of adj.get(u) || []) {
        if (visited.has(e.to)) continue;
        const nd = best + e.len;
        if (nd < (dist.get(e.to) ?? Infinity)) {
          dist.set(e.to, nd);
          prev.set(e.to, { from: u, edge: e });
        }
      }
    }
    if (!prev.has(toId)) return null;
    const seq = [];
    let cur = toId;
    while (cur !== fromId) {
      const step = prev.get(cur);
      if (!step) return null;
      seq.push(step.edge);
      cur = step.from;
    }
    seq.reverse();
    const geoPts = [];
    for (const step of seq) {
      const ed = edgeMap.get(step.key);
      const pts = step.reverse ? [...ed.pts].reverse() : ed.pts;
      for (let i = geoPts.length ? 1 : 0; i < pts.length; i++) geoPts.push(pts[i]);
    }
    return geoPts;
  }

  const sharedTime = { value: 0 };
  const ribbonMat = new THREE.ShaderMaterial({
    uniforms: { uTime: sharedTime },
    vertexShader: LAND_RIBBON_VERT,
    fragmentShader: LAND_RIBBON_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  // 橙色发光陆运接驳车标几何（简化厢式货车轮廓 + 顶部橙光信标）
  const vanBodyGeo = new THREE.BoxGeometry(6.8, 3.2, 3.2);
  vanBodyGeo.translate(0, 1.8, 0);
  const vanMat = new THREE.MeshStandardMaterial({
    color: 0xff8a24,
    emissive: 0xff5a00,
    emissiveIntensity: 0.72,
    roughness: 0.35,
    metalness: 0.25,
  });
  const beaconGeo = new THREE.SphereGeometry(1.15, 10, 8);
  const beaconMat = new THREE.MeshBasicMaterial({ color: 0xffe49c });

  let activeMeshes = [];
  let vehicles = [];
  let lastSig = '';

  function clearVisuals() {
    for (const m of activeMeshes) {
      group.remove(m);
      if (m.geometry && m.geometry !== vanBodyGeo && m.geometry !== beaconGeo) {
        m.geometry.dispose();
      }
    }
    activeMeshes = [];
    vehicles = [];
  }

  function rebuildRoutes(landRoutes) {
    clearVisuals();
    const polylines = [];
    const seenPairs = new Set();

    if (Array.isArray(landRoutes) && landRoutes.length > 0) {
      for (const r of landRoutes) {
        const pairKey = `${r.fromPort}->${r.toPort}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        const geoPts = findRoadPath(r.fromPort, r.toPort);
        if (geoPts && geoPts.length >= 2) {
          polylines.push(geoPts);
        } else {
          const pa = portMap.get(r.fromPort);
          const pb = portMap.get(r.toPort);
          if (pa && pb) polylines.push([[Number(pa.lon), Number(pa.lat)], [Number(pb.lon), Number(pb.lat)]]);
        }
      }
    }

    // 若当前无活跃受影响订单，亮起覆盖全坝相邻站点的主要村道陆运接驳网
    if (!polylines.length) {
      const defaultSpine = [
        ['P03', 'P01'],
        ['P04', 'P09'],
        ['P06', 'P01'],
      ];
      for (const [a, b] of defaultSpine) {
        const geoPts = findRoadPath(a, b);
        if (geoPts && geoPts.length >= 2) polylines.push(geoPts);
      }
    }

    for (let idx = 0; idx < polylines.length; idx++) {
      const sampled = sampleSmoothGeoPolyline(polylines[idx], terrain, 16);
      if (sampled.length < 2) continue;
      const { geo } = buildTerrainRibbon(sampled, terrain.sampleHeight, 4.8);
      const mesh = new THREE.Mesh(geo, ribbonMat);
      mesh.renderOrder = 3;
      group.add(mesh);
      activeMeshes.push(mesh);

      // 每条高亮橙色陆运路线配置 1 辆沿公路行驶的发光接驳车标
      const vanGroup = new THREE.Group();
      const body = new THREE.Mesh(vanBodyGeo, vanMat);
      const beacon = new THREE.Mesh(beaconGeo, beaconMat);
      beacon.position.set(0, 4.1, 0);
      vanGroup.add(body, beacon);
      vanGroup.renderOrder = 4;
      group.add(vanGroup);
      activeMeshes.push(vanGroup);

      const cum = [0];
      let total = 0;
      for (let i = 1; i < sampled.length; i++) {
        total += sampled[i].distanceTo(sampled[i - 1]);
        cum.push(total);
      }
      vehicles.push({
        mesh: vanGroup,
        pts: sampled,
        cum,
        total: Math.max(1, total),
        phase: (idx * 0.31) % 1,
        speedMps: 38 + (idx % 3) * 8,
      });
    }
  }

  return {
    group,
    setSnapshot(snap) {
      const active = Boolean(snap?.weatherMeltdown?.active);
      group.visible = active;
      if (!active) {
        if (lastSig) {
          lastSig = '';
          clearVisuals();
        }
        return;
      }
      const routes = snap?.weatherMeltdown?.landRoutes || [];
      const sig = 'ON:' + routes.map((r) => `${r.fromPort}-${r.toPort}`).sort().join(',');
      if (sig !== lastSig) {
        lastSig = sig;
        rebuildRoutes(routes);
      }
    },
    update(elapsed) {
      if (!group.visible) return;
      sharedTime.value = elapsed;
      for (const v of vehicles) {
        const cycle = (elapsed * v.speedMps / v.total + v.phase) % 2;
        const frac = cycle <= 1 ? cycle : 2 - cycle;
        const dir = cycle <= 1 ? 1 : -1;
        const target = frac * v.total;
        let idx = 1;
        while (idx < v.cum.length - 1 && v.cum[idx] < target) idx++;
        const p0 = v.pts[idx - 1];
        const p1 = v.pts[idx];
        const segLen = Math.max(1e-4, v.cum[idx] - v.cum[idx - 1]);
        const t = Math.max(0, Math.min(1, (target - v.cum[idx - 1]) / segLen));
        const x = p0.x + (p1.x - p0.x) * t;
        const z = p0.z + (p1.z - p0.z) * t;
        const y = terrain.sampleHeight(x, z) + 1.2;
        v.mesh.position.set(x, y, z);
        const dx = (p1.x - p0.x) * dir;
        const dz = (p1.z - p0.z) * dir;
        v.mesh.rotation.y = Math.atan2(-dz, dx);
      }
    },
  };
}
