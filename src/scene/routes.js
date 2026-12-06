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

  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    if (r > 1.0) discard;

    float ang = atan(p.y, p.x);

    // 1. 中心柔和能量底光（不遮挡卫星地面细节）
    float coreGlow = exp(-r * r * 14.0) * 0.42;
    float centerDot = 1.0 - smoothstep(0.045, 0.085, r);

    // 2. 内圈高精度着陆环（细锐微光）
    float innerR = mix(0.24, 0.27, uIsHub);
    float innerLine = 1.0 - smoothstep(0.008, 0.024, abs(r - innerR));
    float innerHalo = exp(-pow((r - innerR) / 0.055, 2.0)) * 0.26;
    float padFill = (1.0 - smoothstep(innerR - 0.02, innerR + 0.02, r)) * 0.11;

    // 3. 中圈旋转方位刻度环（12 段低空起降航标刻度）
    float midR = mix(0.54, 0.58, uIsHub);
    float rotAng = ang + uTime * (uIsHub > 0.5 ? 0.28 : -0.22) + uPhase;
    float segWave = smoothstep(0.18, 0.42, sin(rotAng * 12.0));
    float midArc = (1.0 - smoothstep(0.006, 0.020, abs(r - midR))) * (0.28 + 0.72 * segWave);
    float midHalo = exp(-pow((r - midR) / 0.045, 2.0)) * 0.16;

    // 4. 4 枚精巧十字对准短线（指向着陆点中心）
    float crossMask = max(
      1.0 - smoothstep(0.006, 0.018, abs(p.x)),
      1.0 - smoothstep(0.006, 0.018, abs(p.y))
    );
    float crossBand = smoothstep(innerR + 0.06, innerR + 0.09, r) * (1.0 - smoothstep(midR - 0.06, midR - 0.03, r));
    float crossTicks = crossMask * crossBand * 0.58;

    // 5. 柔和外扩雷达呼吸波纹（无硬边）
    float pulseT = fract(uTime * 0.34 + uPhase);
    float pulseR = mix(innerR, 0.94, pulseT);
    float pulseRing = exp(-pow((r - pulseR) / 0.036, 2.0)) * (1.0 - pulseT) * smoothstep(0.0, 0.12, pulseT) * 0.58;

    // 外缘羽化消隐
    float outerFade = 1.0 - smoothstep(0.84, 1.0, r);

    float intensity = (
      coreGlow
      + centerDot * 0.92
      + padFill
      + innerLine * 0.95
      + innerHalo
      + midArc * 0.78
      + midHalo
      + crossTicks
      + pulseRing
    ) * outerFade;

    vec3 col = mix(uPrimaryColor, uAccentColor, clamp(centerDot * 0.85 + innerLine * 0.55 + pulseRing * 0.4, 0.0, 1.0));
    float alpha = clamp(intensity * 0.88, 0.0, 0.92);
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(col, alpha);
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
    // 底部明亮、向上柔和羽化消隐的轻量光锥
    float vertFade = pow(1.0 - vUv.y, 2.5);
    float shimmer = 0.78 + 0.22 * sin(vUv.y * 10.0 - uTime * 2.4 + uPhase * 6.2831);
    float alpha = vertFade * shimmer * 0.26;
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
    pos.setY(i, groundAt(cx + vx, cz + vz) + 0.9);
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

  // ---- 起降点全息地面航标（贴地曲面网格 + 雷达呼吸波纹 + 柔和光锥） ----
  const regularBeaconGeo = new THREE.CylinderGeometry(0.18, 2.2, 42, 20, 1, true);
  regularBeaconGeo.translate(0, 21, 0);
  const hubBeaconGeo = new THREE.CylinderGeometry(0.24, 2.8, 54, 24, 1, true);
  hubBeaconGeo.translate(0, 27, 0);

  vertiports.forEach((v, idx) => {
    const isHub = v.id === 'P04';
    const phase = (idx * 0.27) % 1;
    const padSize = isHub ? 88 : 70;
    const primaryHex = isHub ? 0x26c6ff : 0x1cb5e8;
    const accentHex = isHub ? 0xffd27a : 0x9cf3ff;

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
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const padMesh = new THREE.Mesh(padGeo, padMat);
    padMesh.position.set(v.x, 0, v.z);
    padMesh.renderOrder = 3;
    group.add(padMesh);

    const gy = groundAt(v.x, v.z);
    const beaconMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: sharedTime,
        uPhase: { value: phase },
        uColor: { value: new THREE.Color(isHub ? 0xffe09a : 0x62e2ff) },
      },
      vertexShader: VERTIPORT_BEACON_VERT,
      fragmentShader: VERTIPORT_BEACON_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const beacon = new THREE.Mesh(isHub ? hubBeaconGeo : regularBeaconGeo, beaconMat);
    beacon.position.set(v.x, gy + 0.9, v.z);
    beacon.renderOrder = 4;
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
