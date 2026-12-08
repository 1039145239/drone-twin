import * as THREE from 'three';
import { buildClearanceProfile } from '../geo/routeProfile.js';
import {
  computePolylineArcLengths,
  computeParallelTransportFrames,
  smoothRouteCurvePoints,
} from '../geo/manualRouteGeometry.mjs';
import {
  buildCorridorTubeGeometry,
  createBackboneMaterial,
} from './routeVisualKit.js';

export const ROUTE_RADIUS = 1.4;
export const ROUTE_RADIAL_SEGMENTS = 6;

/** 航线：密集采样地形并做宽核高程与向心三次样条平滑，保证越山圆润无僵硬折角 */
function buildCurveAndSamples(a, b, groundAt) {
  const prof = buildClearanceProfile(a.x, a.z, b.x, b.z, 40, groundAt, 98);
  const rawPts = [];
  for (let i = 0; i <= prof.steps; i++) {
    rawPts.push({ x: prof.xs[i], y: prof.ys[i], z: prof.zs[i] });
  }
  const sampled = smoothRouteCurvePoints(rawPts, groundAt, {
    sampleStepM: 7.5,
    maxSamples: 190,
    controlStepM: 28,
    cornerFilletPasses: 1,
    elevationPasses: 72,
    minClearance: 24,
    lateralArcM: 0,
  });
  const curve = new THREE.CatmullRomCurve3(
    sampled.map((p) => new THREE.Vector3(p.x, p.y, p.z)),
    false,
    'centripetal',
    0.5
  );
  return { curve, sampled };
}

const VERTIPORT_PAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const VERTIPORT_PAD_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uPhase;
  uniform vec3 uPrimaryColor;
  uniform vec3 uAccentColor;
  uniform float uIsHub;
  varying vec2 vUv;

  float sdBox(vec2 p, vec2 b) {
    vec2 d = abs(p) - b;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  }

  // 精密六边形能量微蜂窝网（低空碳晶起降坪纹理）
  float hexGrid(vec2 p) {
    p *= 14.0;
    vec2 r = vec2(1.0, 1.7320508);
    vec2 h = r * 0.5;
    vec2 a = mod(p, r) - h;
    vec2 b = mod(p - h, r) - h;
    vec2 gv = dot(a, a) < dot(b, b) ? a : b;
    float edge = max(abs(gv.x), dot(abs(gv), normalize(r)));
    return smoothstep(0.44, 0.50, edge);
  }

  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    if (r > 1.0) discard;

    float ang = atan(p.y, p.x);
    float padR = mix(0.56, 0.62, uIsHub);

    // 1. 深空碳晶半透明玻璃基底（隐约透出彭城坝实景地形，高级不突兀）
    float discMask = 1.0 - smoothstep(padR - 0.014, padR + 0.010, r);
    float radialDepth = clamp(1.0 - (r / padR) * 0.65, 0.0, 1.0);
    vec3 obsidianBase = mix(vec3(0.015, 0.065, 0.15), vec3(0.035, 0.14, 0.28), radialDepth);
    float hexLine = hexGrid(p) * discMask * (0.25 + 0.55 * smoothstep(0.18, padR, r));
    vec3 discCol = obsidianBase + uPrimaryColor * hexLine * 0.24;

    // 2. 精密航空内环 + 四向方位锁定刻度（N/E/S/W 精密准星）
    float innerRingR = padR * 0.80;
    float innerDash = smoothstep(-0.1, 0.25, sin(ang * 24.0 - uTime * 0.18));
    float innerRing = (1.0 - smoothstep(0.005, 0.016, abs(r - innerRingR))) * (0.45 + 0.55 * innerDash);
    float rimRing = 1.0 - smoothstep(0.006, 0.020, abs(r - padR));
    float rimGlow = exp(-pow((r - padR) / 0.042, 2.0)) * 0.42;

    // 四向精密短准星刻线
    float cardinalCross = (1.0 - smoothstep(0.006, 0.014, min(abs(p.x), abs(p.y))))
      * smoothstep(padR * 0.64, padR * 0.68, r)
      * (1.0 - smoothstep(padR * 0.94, padR * 0.98, r));

    // 3. 精致纤细双描边全息「H」徽标（中空微光设计，轻盈锐利、绝不遮抢无人机主体）
    float hScale = padR * 0.42;
    vec2 hp = p / hScale;
    float barW = 0.115;
    float barH = 0.68;
    float leftLeg = sdBox(hp - vec2(-0.42, 0.0), vec2(barW, barH));
    float rightLeg = sdBox(hp - vec2(0.42, 0.0), vec2(barW, barH));
    float crossBar = sdBox(hp, vec2(0.42, 0.10));
    float hDist = min(min(leftLeg, rightLeg), crossBar);

    // 外发光柔晕 + 锐利霓虹边框 + 柔和半透明内部填充
    float hOutline = (1.0 - smoothstep(0.010, 0.036, abs(hDist))) * discMask;
    float hCore = (1.0 - smoothstep(-0.012, 0.014, hDist)) * discMask;
    float hHalo = exp(-max(hDist, 0.0) * 14.0) * discMask * 0.26;
    float hBreath = 0.86 + 0.14 * sin(uTime * 2.2 + uPhase * 6.2831);

    // 4. 顺滑 90° 全息雷达扫描扇区
    float sweepAng = mod(ang - uTime * (uIsHub > 0.5 ? 0.95 : 0.72) + uPhase * 6.2831, 6.2831853);
    float sweepSector = exp(-sweepAng * 2.6) * discMask * smoothstep(0.08, padR * 0.95, r);

    // 5. 外围悬空量子刻度环 + 向外扩散的柔和声呐脉冲
    float holoR = mix(0.76, 0.81, uIsHub);
    float rotAng = ang + uTime * (uIsHub > 0.5 ? 0.24 : -0.18) + uPhase;
    float segWave = smoothstep(0.18, 0.48, sin(rotAng * 12.0));
    float holoRing = (1.0 - smoothstep(0.005, 0.017, abs(r - holoR))) * (0.28 + 0.72 * segWave);
    float holoGlow = exp(-pow((r - holoR) / 0.044, 2.0)) * 0.28;

    float pulseT = fract(uTime * 0.28 + uPhase);
    float pulseR = mix(padR + 0.02, 0.97, pulseT);
    float pulseRing = exp(-pow((r - pulseR) / 0.028, 2.0)) * (1.0 - pulseT) * smoothstep(0.0, 0.14, pulseT) * 0.52;

    float outerFade = 1.0 - smoothstep(0.88, 1.0, r);

    // 合成高级科技配色（枢纽站带一丝香槟冷金点缀，标准驿站为纯粹冰青+量子蓝）
    vec3 ringAccent = mix(uPrimaryColor, uAccentColor, uIsHub * 0.75);
    vec3 hGlowCol = mix(vec3(0.52, 0.96, 1.0), vec3(0.95, 0.99, 1.0), 0.55);

    vec3 col = discCol;
    col += uPrimaryColor * sweepSector * 0.36;
    col += ringAccent * (innerRing * 0.62 + rimRing * 0.95 + cardinalCross * 0.85);
    col += mix(uPrimaryColor, uAccentColor, 0.55) * rimGlow * 0.55;
    col += hGlowCol * (hCore * 0.42 + hOutline * 0.92 + hHalo) * hBreath;

    vec3 outerCol = mix(uPrimaryColor, uAccentColor, clamp(holoRing * 0.6 + pulseRing * 0.5, 0.0, 1.0));
    float outerAlpha = clamp((holoRing * 0.86 + holoGlow + pulseRing) * outerFade, 0.0, 0.78);
    float innerAlpha = clamp(
      discMask * 0.54 + (innerRing * 0.42 + rimRing * 0.65 + cardinalCross * 0.5 + hOutline * 0.72 + hCore * 0.30 + sweepSector * 0.22),
      0.0,
      0.86
    );

    float totalAlpha = max(innerAlpha, outerAlpha);
    if (totalAlpha < 0.01) discard;
    vec3 finalCol = mix(outerCol, col, clamp(innerAlpha / max(totalAlpha, 0.001), 0.0, 1.0));
    finalCol += outerCol * outerAlpha * (1.0 - discMask * 0.85) * 0.45;
    gl_FragColor = vec4(finalCol, totalAlpha);
  }
`;

const VERTIPORT_BEACON_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const VERTIPORT_BEACON_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uPhase;
  uniform vec3 uColor;
  varying vec2 vUv;

  void main() {
    // 底部柔和、向上轻盈羽化的极淡全息指引光束（绝不抢无人机主体）
    float vertFade = pow(1.0 - vUv.y, 2.8);
    float shimmer = 0.80 + 0.20 * sin(vUv.y * 10.0 - uTime * 2.2 + uPhase * 6.2831);
    float alpha = vertFade * shimmer * 0.16;
    if (alpha < 0.006) discard;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

function buildTerrainConformingPadGeometry(cx, cz, size, groundAt, segments = 12) {
  const geo = new THREE.PlaneGeometry(size, size, segments, segments);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const vx = pos.getX(i);
    const vz = pos.getZ(i);
    pos.setY(i, groundAt(cx + vx, cz + vz) + 0.42);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

export function createNetwork(scene, vertiports, groundAt) {
  const group = new THREE.Group();
  scene.add(group);
  const routeGroup = new THREE.Group();
  group.add(routeGroup);

  const sharedTime = { value: 0 };

  // ---- 起降点全息地面航标（深空碳晶半透明起降坪 + 雷达扇扫 + 极淡全息光柱） ----
  const regularBeaconGeo = new THREE.CylinderGeometry(0.14, 1.8, 38, 20, 1, true);
  regularBeaconGeo.translate(0, 19, 0);
  const hubBeaconGeo = new THREE.CylinderGeometry(0.20, 2.4, 48, 24, 1, true);
  hubBeaconGeo.translate(0, 24, 0);

  vertiports.forEach((v, idx) => {
    const isHub = v.id === 'P04';
    const phase = (idx * 0.27) % 1;
    const padSize = isHub ? 76 : 60;
    const primaryHex = isHub ? 0x00e5ff : 0x1cb5e8;
    const accentHex = isHub ? 0xffd685 : 0x7ef9ff;

    const padGeo = buildTerrainConformingPadGeometry(v.x, v.z, padSize, groundAt, 12);
    const padMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: sharedTime,
        uPhase: { value: phase },
        uPrimaryColor: { value: new THREE.Color(primaryHex) },
        uAccentColor: { value: new THREE.Color(accentHex) },
        uIsHub: { value: isHub ? 1.0 : 0.0 },
      },
      vertexShader: VERTIPORT_PAD_VERT,
      fragmentShader: VERTIPORT_PAD_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const padMesh = new THREE.Mesh(padGeo, padMat);
    padMesh.position.set(v.x, 0, v.z);
    padMesh.renderOrder = 1;
    group.add(padMesh);

    const gy = groundAt(v.x, v.z);
    const beaconMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: sharedTime,
        uPhase: { value: phase },
        uColor: { value: new THREE.Color(isHub ? 0x9ef7ff : 0x4ad8ff) },
      },
      vertexShader: VERTIPORT_BEACON_VERT,
      fragmentShader: VERTIPORT_BEACON_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const beacon = new THREE.Mesh(isHub ? hubBeaconGeo : regularBeaconGeo, beaconMat);
    beacon.position.set(v.x, gy + 0.45, v.z);
    beacon.renderOrder = 2;
    group.add(beacon);
  });

  // ---- 航线网络：P04 场镇为枢纽的骨干网 + 局部短连 ----
  const edges = [];
  const seen = new Set();

  const addEdge = (i, j) => {
    if (i === j) return;
    const key = i < j ? `${i}-${j}` : `${j}-${i}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push([i, j]);
  };

  const dist2 = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  const hubIdx = Math.max(0, vertiports.findIndex((v) => v.id === 'P04'));

  // 1) 枢纽到每个点（星形骨干）
  vertiports.forEach((v, i) => {
    if (i !== hubIdx) addEdge(hubIdx, i);
  });

  // 2) 局部短连：离枢纽较远且在 900 m 内的相邻点，补一条横向
  vertiports.forEach((a, i) => {
    if (i === hubIdx) return;
    const near = vertiports
      .map((b, j) => ({ j, d: dist2(a, b) }))
      .filter((o) => o.j !== i && o.j !== hubIdx && o.d < 900)
      .sort((p, q) => p.d - q.d)[0];
    if (near) addEdge(i, near.j);
  });

  const sharedBackboneMat = createBackboneMaterial(sharedTime, { wavePeriod: 280, waveSpeed: 46 });
  const routes = [];

  for (const [i, j] of edges.slice(0, 26)) {
    const { curve, sampled } = buildCurveAndSamples(vertiports[i], vertiports[j], groundAt);
    const { points, distances } = computePolylineArcLengths(sampled);
    const frames = computeParallelTransportFrames(points);
    const geo = buildCorridorTubeGeometry(points, distances, frames, ROUTE_RADIUS * 0.74, 12);

    const mesh = new THREE.Mesh(geo, sharedBackboneMat);
    mesh.renderOrder = 2;
    routeGroup.add(mesh);

    routes.push({ curve, mesh, from: i, to: j });
  }

  return {
    group,
    routeGroup,
    routes,
    vertiports,
    update(elapsed) {
      sharedTime.value = elapsed;
    },
  };
}
