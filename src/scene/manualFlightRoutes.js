import * as THREE from 'three';
import { planSafePath, segmentHitsNoFlyZones } from '../../shared/nofly_path.mjs';
import { resolveManualFlightTarget } from '../geo/manualFlightLeg.mjs';
import { buildGuidanceProfile } from '../geo/guidanceProfile.mjs';
import {
  computePolylineArcLengths,
  computeParallelTransportFrames,
  computeRouteDashMetrics,
  sampleChevronPlacements,
  findDetourCornerPoints,
} from '../geo/manualRouteGeometry.mjs';
import { ROUTE_RADIUS } from './routes.js';

const CORE_RADIUS = ROUTE_RADIUS * 1.12;
const HALO_RADIUS = CORE_RADIUS * 1.92;
const TUBE_RADIAL_SEGMENTS = 12;

/**
 * 平行传输管道几何体：保留精确米制弧长 aDist 与径向法线 aRadial，
 * 供着色器做相机距离自适应粗细补偿与柱面高光/发光边缘渲染。
 */
function buildCorridorTubeGeometry(points, distances, frames, radius, radialSegments = TUBE_RADIAL_SEGMENTS) {
  const ringCount = points.length;
  const cols = radialSegments + 1;
  const vertexCount = ringCount * cols;

  const positions = new Float32Array(vertexCount * 3);
  const radials = new Float32Array(vertexCount * 3);
  const dists = new Float32Array(vertexCount);
  const indices = [];

  for (let i = 0; i < ringCount; i++) {
    const p = points[i];
    const n = frames.normals[i];
    const b = frames.binormals[i];
    const dist = distances[i];

    for (let j = 0; j <= radialSegments; j++) {
      const theta = (j / radialSegments) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const rx = n.x * cosT + b.x * sinT;
      const ry = n.y * cosT + b.y * sinT;
      const rz = n.z * cosT + b.z * sinT;

      const vIdx = i * cols + j;
      positions[vIdx * 3] = p.x + rx * radius;
      positions[vIdx * 3 + 1] = p.y + ry * radius;
      positions[vIdx * 3 + 2] = p.z + rz * radius;

      radials[vIdx * 3] = rx;
      radials[vIdx * 3 + 1] = ry;
      radials[vIdx * 3 + 2] = rz;

      dists[vIdx] = dist;
    }
  }

  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * cols + j;
      const b = (i + 1) * cols + j;
      const c = (i + 1) * cols + (j + 1);
      const d = i * cols + (j + 1);
      indices.push(a, b, d, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aRadial', new THREE.BufferAttribute(radials, 3));
  geo.setAttribute('aDist', new THREE.BufferAttribute(dists, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

/** 贴合山地的地面投影虚线带几何体，为手动驾驶提供直观水平对准与高度参照。 */
function buildGroundTrackGeometry(points, distances, groundAt, halfWidth = 2.1) {
  const n = points.length;
  const positions = new Float32Array(n * 2 * 3);
  const sides = new Float32Array(n * 2 * 3);
  const across = new Float32Array(n * 2);
  const dists = new Float32Array(n * 2);
  const indices = [];

  for (let i = 0; i < n; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(n - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const hLen = Math.hypot(dx, dz) || 1;
    const sx = -dz / hLen;
    const sz = dx / hLen;

    const p = points[i];
    const gy = groundAt(p.x, p.z) + 2.2;
    const dist = distances[i];

    for (let side = 0; side < 2; side++) {
      const sign = side === 0 ? -1 : 1;
      const vIdx = i * 2 + side;
      positions[vIdx * 3] = p.x + sx * halfWidth * sign;
      positions[vIdx * 3 + 1] = gy;
      positions[vIdx * 3 + 2] = p.z + sz * halfWidth * sign;

      sides[vIdx * 3] = sx * sign;
      sides[vIdx * 3 + 1] = 0;
      sides[vIdx * 3 + 2] = sz * sign;

      across[vIdx] = sign;
      dists[vIdx] = dist;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const a = i * 2;
    const b = i * 2 + 1;
    const c = (i + 1) * 2;
    const d = (i + 1) * 2 + 1;
    indices.push(a, c, b, b, c, d);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSide', new THREE.BufferAttribute(sides, 3));
  geo.setAttribute('aAcross', new THREE.BufferAttribute(across, 1));
  geo.setAttribute('aDist', new THREE.BufferAttribute(dists, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

/** 航线与地形之间的轻透高度引导幕墙，带水平法线供着色器在近距追尾/正对视角自动消隐，避免遮挡视线。 */
function buildAltitudeCurtainGeometry(points, distances, groundAt) {
  const n = points.length;
  const positions = new Float32Array(n * 2 * 3);
  const normals = new Float32Array(n * 2 * 3);
  const vCoords = new Float32Array(n * 2);
  const dists = new Float32Array(n * 2);
  const indices = [];

  for (let i = 0; i < n; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(n - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const hLen = Math.hypot(dx, dz) || 1;
    const nx = -dz / hLen;
    const nz = dx / hLen;

    const p = points[i];
    const gy = Math.min(p.y - 0.5, groundAt(p.x, p.z) + 1.8);
    const dist = distances[i];

    const topIdx = i * 2;
    positions[topIdx * 3] = p.x;
    positions[topIdx * 3 + 1] = p.y;
    positions[topIdx * 3 + 2] = p.z;
    normals[topIdx * 3] = nx;
    normals[topIdx * 3 + 1] = 0;
    normals[topIdx * 3 + 2] = nz;
    vCoords[topIdx] = 1.0;
    dists[topIdx] = dist;

    const botIdx = i * 2 + 1;
    positions[botIdx * 3] = p.x;
    positions[botIdx * 3 + 1] = gy;
    positions[botIdx * 3 + 2] = p.z;
    normals[botIdx * 3] = nx;
    normals[botIdx * 3 + 1] = 0;
    normals[botIdx * 3 + 2] = nz;
    vCoords[botIdx] = 0.0;
    dists[botIdx] = dist;
  }

  for (let i = 0; i < n - 1; i++) {
    const t0 = i * 2;
    const b0 = i * 2 + 1;
    const t1 = (i + 1) * 2;
    const b1 = (i + 1) * 2 + 1;
    indices.push(t0, b0, t1, t1, b0, b1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aNormal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('aV', new THREE.BufferAttribute(vCoords, 1));
  geo.setAttribute('aDist', new THREE.BufferAttribute(dists, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

/** 合并为单 Draw Call 的 3D 航向箭头（>>>），带轻微立体脊线，在俯视、追尾与 FPV 浅视角下均清晰辨识方向。 */
function buildChevronsGeometry(placements) {
  if (!placements.length) return null;

  // 单个 3D 立体飞翼箭头（7 顶点、8 三角形：上下双面脊线保证浅俯角 FPV 也清晰可见）
  const localVerts = [
    [0.0, 0.0, 7.8],    // 0: 尖端
    [-6.8, -0.2, -3.4], // 1: 左外翼尖
    [-2.9, 0.0, -4.5],  // 2: 左内翼根
    [0.0, 1.9, 1.8],    // 3: 上脊中心
    [0.0, -1.5, 1.8],   // 4: 下脊中心
    [2.9, 0.0, -4.5],   // 5: 右内翼根
    [6.8, -0.2, -3.4],  // 6: 右外翼尖
  ];
  const localTris = [
    // 上翼面
    [0, 1, 2],
    [0, 2, 3],
    [0, 3, 5],
    [0, 5, 6],
    // 下翼面（增强 FPV 与仰视角度立体感）
    [0, 2, 4],
    [0, 4, 5],
    [2, 3, 4],
    [5, 4, 3],
  ];
  const localEdge = [1.0, 0.28, 0.72, 1.0, 0.92, 0.72, 0.28];

  const vertsPerChevron = localVerts.length;
  const totalVerts = placements.length * vertsPerChevron;
  const positions = new Float32Array(totalVerts * 3);
  const offsets = new Float32Array(totalVerts * 3);
  const dists = new Float32Array(totalVerts);
  const cores = new Float32Array(totalVerts);
  const indices = [];

  placements.forEach((item, cIdx) => {
    const { pos, tangent, right, up, distance } = item;
    const baseV = cIdx * vertsPerChevron;

    for (let k = 0; k < vertsPerChevron; k++) {
      const [lx, ly, lz] = localVerts[k];
      const ox = right.x * lx + up.x * ly + tangent.x * lz;
      const oy = right.y * lx + up.y * ly + tangent.y * lz;
      const oz = right.z * lx + up.z * ly + tangent.z * lz;

      const vIdx = baseV + k;
      // 略微抬升 0.6m 置于管芯正上方，减少与虚线管体的穿插
      positions[vIdx * 3] = pos.x + up.x * 0.6;
      positions[vIdx * 3 + 1] = pos.y + up.y * 0.6;
      positions[vIdx * 3 + 2] = pos.z + up.z * 0.6;

      offsets[vIdx * 3] = ox;
      offsets[vIdx * 3 + 1] = oy;
      offsets[vIdx * 3 + 2] = oz;

      dists[vIdx] = distance;
      cores[vIdx] = localEdge[k];
    }

    for (const [i0, i1, i2] of localTris) {
      indices.push(baseV + i0, baseV + i1, baseV + i2);
    }
  });

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aOffset', new THREE.BufferAttribute(offsets, 3));
  geo.setAttribute('aDist', new THREE.BufferAttribute(dists, 1));
  geo.setAttribute('aCore', new THREE.BufferAttribute(cores, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

const coreTubeVertex = /* glsl */ `
  attribute vec3 aRadial;
  attribute float aDist;
  uniform float uExpandScale;
  uniform float uMaxExpand;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    vec4 baseWorld = modelMatrix * vec4(position, 1.0);
    float camDist = distance(cameraPosition, baseWorld.xyz);
    float expand = clamp((camDist - 120.0) * uExpandScale, 0.0, uMaxExpand);
    vec3 displaced = position + aRadial * expand;
    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);

    vDist = aDist;
    vCamDist = camDist;
    vNormalWorld = normalize(mat3(modelMatrix) * aRadial);
    vViewDir = normalize(cameraPosition - worldPos.xyz);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const coreTubeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uEdgeColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uDashPeriod;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float aa = clamp(fwidth(vDist / max(uDashPeriod, 1.0)) * 1.4, 0.018, 0.12);
    float headEdge = smoothstep(0.0, 0.055 + aa, phase);
    float tailEdge = 1.0 - smoothstep(0.56 - aa, 0.625 + aa, phase);
    float dash = headEdge * tailEdge;
    if (dash < 0.015) discard;

    // 沿飞行方向前进的彗星式流光波（亮头 + 柔拖尾）
    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float trail = smoothstep(0.42, 0.86, flow) * (1.0 - smoothstep(0.86, 0.985, flow));
    float head = smoothstep(0.76, 0.90, flow) * (1.0 - smoothstep(0.90, 0.985, flow));

    // 柱面中心亮芯 + 深翠绿对比边缘，在晴天绿山与白屋顶背景下均保持高辨识度
    float facing = abs(dot(normalize(vNormalWorld), normalize(vViewDir)));
    float coreMask = smoothstep(0.20, 0.80, facing);
    vec3 bodyCol = mix(uEdgeColor, uColor, coreMask);
    vec3 brightCore = mix(bodyCol, vec3(0.78, 1.0, 0.89), pow(facing, 2.3) * 0.44);
    vec3 color = mix(brightCore, uHighlightColor, clamp(trail * 0.56 + head * 0.90, 0.0, 1.0));

    float alpha = dash * clamp(0.86 + trail * 0.10 + head * 0.14, 0.0, 1.0);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

const haloTubeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uDashPeriod;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float dash = smoothstep(0.0, 0.09, phase) * (1.0 - smoothstep(0.54, 0.67, phase));
    if (dash < 0.01) discard;

    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.45, 0.88, flow) * (1.0 - smoothstep(0.88, 0.99, flow));

    float facing = abs(dot(normalize(vNormalWorld), normalize(vViewDir)));
    float softGlow = pow(facing, 2.1);
    // 近距追尾/FPV 时适度收敛外泛光，避免强泛光遮蔽近处虚线段
    float nearCalm = mix(0.32, 1.0, smoothstep(55.0, 210.0, vCamDist));
    vec3 color = mix(uColor, uHighlightColor, pulse * 0.68);
    float alpha = dash * softGlow * nearCalm * (0.18 + pulse * 0.34);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

const chevronVertex = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aDist;
  attribute float aCore;
  uniform float uTime;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  varying float vPulse;
  varying float vCore;

  void main() {
    vec4 centerWorld = modelMatrix * vec4(position, 1.0);
    float camDist = distance(cameraPosition, centerWorld.xyz);
    float scale = clamp(0.68 + (camDist - 120.0) * 0.00085, 0.65, 1.85);

    float flow = fract((aDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.52, 0.88, flow) * (1.0 - smoothstep(0.88, 0.99, flow));
    scale *= (1.0 + pulse * 0.24);

    vec3 displaced = position + aOffset * scale;
    vPulse = pulse;
    vCore = aCore;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const chevronFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  varying float vPulse;
  varying float vCore;

  void main() {
    vec3 baseCol = mix(uColor * 0.88, vec3(0.72, 1.0, 0.86), vCore * 0.48);
    vec3 color = mix(baseCol, uHighlightColor, vPulse * 0.86);
    float alpha = clamp(0.76 + vCore * 0.14 + vPulse * 0.22, 0.0, 1.0);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

const groundTrackVertex = /* glsl */ `
  attribute vec3 aSide;
  attribute float aAcross;
  attribute float aDist;
  varying float vAcross;
  varying float vDist;

  void main() {
    vec4 baseWorld = modelMatrix * vec4(position, 1.0);
    float camDist = distance(cameraPosition, baseWorld.xyz);
    float expand = clamp((camDist - 160.0) * 0.0020, 0.0, 3.0);
    vec3 displaced = position + aSide * expand;
    vAcross = aAcross;
    vDist = aDist;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const groundTrackFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uDashPeriod;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  varying float vAcross;
  varying float vDist;

  void main() {
    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float dash = smoothstep(0.0, 0.08, phase) * (1.0 - smoothstep(0.55, 0.65, phase));
    if (dash < 0.01) discard;

    float edgeFade = 1.0 - smoothstep(0.55, 1.0, abs(vAcross));
    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.48, 0.88, flow) * (1.0 - smoothstep(0.88, 0.99, flow));
    vec3 color = mix(uColor * 0.74, uHighlightColor, pulse * 0.58);
    float alpha = dash * edgeFade * (0.34 + pulse * 0.24);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

const curtainVertex = /* glsl */ `
  attribute vec3 aNormal;
  attribute float aV;
  attribute float aDist;
  varying float vV;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vV = aV;
    vDist = aDist;
    vCamDist = distance(cameraPosition, worldPos.xyz);
    vNormalWorld = normalize(mat3(modelMatrix) * aNormal);
    vViewDir = normalize(cameraPosition - worldPos.xyz);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const curtainFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  varying float vV;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    // 追尾/FPV 近距和正对航向掠射角自动消隐，避免机身前后出现绿色雾幕
    float nearFade = smoothstep(85.0, 210.0, vCamDist);
    float angleFade = smoothstep(0.14, 0.48, abs(dot(normalize(vNormalWorld), normalize(vViewDir))));
    float visibility = nearFade * angleFade;
    if (visibility < 0.01) discard;

    float topBand = smoothstep(0.72, 1.0, vV);
    float botBand = 1.0 - smoothstep(0.0, 0.14, vV);
    float baseVeil = 0.018 + topBand * 0.072 + botBand * 0.045;

    // 周期性垂直高度标尺细线
    float tickPhase = fract(vDist / 84.0);
    float tick = (1.0 - smoothstep(0.0, 0.022, tickPhase)) + smoothstep(0.978, 1.0, tickPhase);

    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.50, 0.88, flow) * (1.0 - smoothstep(0.88, 0.99, flow));

    vec3 color = mix(uColor, uHighlightColor, pulse * 0.55 + topBand * 0.22);
    float alpha = (baseVeil + tick * 0.07) * (1.0 + pulse * 0.65) * visibility;
    gl_FragColor = vec4(color, clamp(alpha, 0.0, 0.20));
    #include <colorspace_fragment>
  }
`;

const beaconRingVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const beaconRingFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  varying vec2 vUv;

  void main() {
    float r = length(vUv * 2.0 - 1.0);
    if (r > 1.0) discard;

    // 双重扩散脉冲圆环 + 清晰外廓定位圈
    float p1 = fract(uTime * 0.55);
    float p2 = fract(uTime * 0.55 + 0.5);
    float ring1 = (1.0 - smoothstep(0.0, 0.06, abs(r - (0.24 + p1 * 0.72)))) * (1.0 - p1);
    float ring2 = (1.0 - smoothstep(0.0, 0.06, abs(r - (0.24 + p2 * 0.72)))) * (1.0 - p2);
    float outerRim = 1.0 - smoothstep(0.0, 0.045, abs(r - 0.90));
    float innerRim = 1.0 - smoothstep(0.0, 0.05, abs(r - 0.36));
    float coreGlow = (1.0 - smoothstep(0.0, 0.42, r)) * 0.24;

    float intensity = clamp(outerRim * 0.88 + innerRim * 0.72 + (ring1 + ring2) * 0.95 + coreGlow, 0.0, 1.0);
    if (intensity < 0.015) discard;
    vec3 color = mix(uColor, uHighlightColor, clamp((ring1 + ring2) * 0.6 + innerRim * 0.4, 0.0, 1.0));
    gl_FragColor = vec4(color, intensity * 0.86);
    #include <colorspace_fragment>
  }
`;

const beaconColumnVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const beaconColumnFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  varying vec2 vUv;

  void main() {
    float verticalFade = pow(1.0 - vUv.y, 1.75) * smoothstep(0.0, 0.08, vUv.y);
    float rise = fract(vUv.y * 3.0 - uTime * 0.65);
    float band = smoothstep(0.0, 0.14, rise) * (1.0 - smoothstep(0.14, 0.42, rise));
    vec3 color = mix(uColor, uHighlightColor, band * 0.65);
    float alpha = verticalFade * (0.20 + band * 0.34);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

export function createManualFlightRoutes(scene, vertiports, terrain) {
  const ports = new Map();
  const portNames = new Map();
  for (const port of vertiports) {
    const point = [Number(port.lon), Number(port.lat)];
    ports.set(port.id, point);
    portNames.set(port.name, portNames.has(port.name) ? null : point);
  }

  const sharedTime = { value: 0 };
  const sharedDashPeriod = { value: 34 };
  const sharedWavePeriod = { value: 160 };
  const sharedWaveSpeed = { value: 84 };

  const primaryGreen = new THREE.Color(0x1ae882);
  const deepEdgeGreen = new THREE.Color(0x045c36);
  const brightMint = new THREE.Color(0xeafff5);

  const coreMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uEdgeColor: { value: deepEdgeGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
      uDashPeriod: sharedDashPeriod,
      uWavePeriod: sharedWavePeriod,
      uWaveSpeed: sharedWaveSpeed,
      uExpandScale: { value: 0.0021 },
      uMaxExpand: { value: 3.1 },
    },
    vertexShader: coreTubeVertex,
    fragmentShader: coreTubeFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const haloMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
      uDashPeriod: sharedDashPeriod,
      uWavePeriod: sharedWavePeriod,
      uWaveSpeed: sharedWaveSpeed,
      uExpandScale: { value: 0.0034 },
      uMaxExpand: { value: 5.2 },
    },
    vertexShader: coreTubeVertex,
    fragmentShader: haloTubeFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
  });

  const chevronMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0x36f598) },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
      uWavePeriod: sharedWavePeriod,
      uWaveSpeed: sharedWaveSpeed,
    },
    vertexShader: chevronVertex,
    fragmentShader: chevronFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const groundMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
      uDashPeriod: sharedDashPeriod,
      uWavePeriod: sharedWavePeriod,
      uWaveSpeed: sharedWaveSpeed,
    },
    vertexShader: groundTrackVertex,
    fragmentShader: groundTrackFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const curtainMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
      uWavePeriod: sharedWavePeriod,
      uWaveSpeed: sharedWaveSpeed,
    },
    vertexShader: curtainVertex,
    fragmentShader: curtainFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const beaconRingMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
    },
    vertexShader: beaconRingVertex,
    fragmentShader: beaconRingFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const beaconColumnMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryGreen },
      uHighlightColor: { value: brightMint },
      uTime: sharedTime,
    },
    vertexShader: beaconColumnVertex,
    fragmentShader: beaconColumnFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const anchorRingMaterial = new THREE.MeshBasicMaterial({
    color: 0x3ef29b,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const detourNodeMaterial = new THREE.MeshBasicMaterial({
    color: 0x80ffbe,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });

  const targets = new Map();
  const guides = new Map();
  let zones = null;
  let zoneKey = '';
  let visibleGroup = null;

  function removeGuide(id, guide) {
    if (guide.group) {
      scene.remove(guide.group);
      guide.group.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
      });
    }
    guides.delete(id);
  }

  function setSnapshot(snap) {
    if (Array.isArray(snap?.noflyZones)) {
      zones = snap.noflyZones.filter((zone) => zone.active);
      zoneKey = JSON.stringify(zones.map(({ id, lon, lat, radiusM, shape, polygon }) => [id, lon, lat, radiusM, shape, polygon]));
    }
    const orders = new Map((snap?.orders ?? []).map((order) => [order.id, order]));
    targets.clear();
    for (const drone of snap?.drones ?? []) {
      const destination = resolveManualFlightTarget(drone, orders.get(drone.orderId), ports, portNames);
      if (!destination) continue;
      const [lon, lat] = destination;
      const key = `${drone.orderId}:${drone.stage}:${drone.manualHolder}:${lon},${lat}`;
      targets.set(drone.id, { key, end: { lon, lat } });
    }
    for (const [id, guide] of guides) {
      if (guide.key !== targets.get(id)?.key) removeGuide(id, guide);
    }
  }

  function buildGuide(pos, target) {
    const start = terrain.unproject(pos.x, pos.z);
    const plan = planSafePath(start, target.end, zones);
    if (!plan.ok) return { key: target.key, start, zoneKey, blocked: true };

    const waypoints = plan.path.map(({ lon, lat }) => terrain.project(lon, lat));
    waypoints[0] = { x: pos.x, z: pos.z };
    const end = waypoints.at(-1);
    const endGroundY = terrain.sampleHeight(end.x, end.z);
    const profile = buildGuidanceProfile(waypoints, pos.y, endGroundY + 2, terrain.sampleHeight);
    const { points, distances, totalLength, horizontalLength } = computePolylineArcLengths(profile);

    const guide = { key: target.key, start, zoneKey, path: plan.path, length: totalLength, blocked: false };
    if (totalLength <= 0.001 || points.length < 2) return guide;

    const frames = computeParallelTransportFrames(points);
    const group = new THREE.Group();
    group.visible = false;

    // 1. 地面投影虚线与轻透高度引导幕墙（仅非纯垂直降落航段渲染）
    if (horizontalLength >= 2.0) {
      const curtainMesh = new THREE.Mesh(
        buildAltitudeCurtainGeometry(points, distances, terrain.sampleHeight),
        curtainMaterial
      );
      curtainMesh.renderOrder = 3;
      group.add(curtainMesh);

      const groundMesh = new THREE.Mesh(
        buildGroundTrackGeometry(points, distances, terrain.sampleHeight, 2.2),
        groundMaterial
      );
      groundMesh.renderOrder = 4;
      group.add(groundMesh);
    }

    // 2. 外层柔和泛光管体 + 核心高对比绿色虚线管体
    const haloMesh = new THREE.Mesh(
      buildCorridorTubeGeometry(points, distances, frames, HALO_RADIUS, TUBE_RADIAL_SEGMENTS),
      haloMaterial
    );
    haloMesh.renderOrder = 5;
    group.add(haloMesh);

    const coreMesh = new THREE.Mesh(
      buildCorridorTubeGeometry(points, distances, frames, CORE_RADIUS, TUBE_RADIAL_SEGMENTS),
      coreMaterial
    );
    coreMesh.renderOrder = 6;
    group.add(coreMesh);

    // 3. 沿飞行方向排列的 3D 动态流光箭头（>>>）
    if (horizontalLength >= 24.0) {
      const chevronPlacements = sampleChevronPlacements(points, distances, totalLength);
      const chevronGeo = buildChevronsGeometry(chevronPlacements);
      if (chevronGeo) {
        const chevronMesh = new THREE.Mesh(chevronGeo, chevronMaterial);
        chevronMesh.renderOrder = 7;
        group.add(chevronMesh);
      }
    }

    // 4. 起点接管锚点环（轻量化提示固定路线起点）
    const startPt = points[0];
    const startRing = new THREE.Mesh(new THREE.RingGeometry(4.2, 6.2, 28), anchorRingMaterial);
    startRing.rotation.x = -Math.PI / 2;
    startRing.position.set(startPt.x, startPt.y, startPt.z);
    startRing.renderOrder = 6;
    group.add(startRing);

    // 5. 绕飞禁飞区折角节点标识
    const detourCorners = findDetourCornerPoints(points, distances, waypoints);
    for (const corner of detourCorners) {
      const node = new THREE.Mesh(new THREE.OctahedronGeometry(4.6, 0), detourNodeMaterial);
      node.position.set(corner.pos.x, corner.pos.y, corner.pos.z);
      node.renderOrder = 7;
      group.add(node);

      const cornerRing = new THREE.Mesh(new THREE.RingGeometry(7.2, 9.2, 24), anchorRingMaterial);
      cornerRing.rotation.x = -Math.PI / 2;
      cornerRing.position.set(corner.pos.x, corner.pos.y, corner.pos.z);
      cornerRing.renderOrder = 7;
      group.add(cornerRing);
    }

    // 6. 当前目标点脉冲降落信标（动态扩散绿环 + 柔和垂直光柱）
    const beaconRing = new THREE.Mesh(new THREE.PlaneGeometry(92, 92), beaconRingMaterial);
    beaconRing.rotation.x = -Math.PI / 2;
    beaconRing.position.set(end.x, endGroundY + 2.8, end.z);
    beaconRing.renderOrder = 4;
    group.add(beaconRing);

    const beaconColumn = new THREE.Mesh(new THREE.CylinderGeometry(5.5, 9.5, 96, 20, 1, true), beaconColumnMaterial);
    beaconColumn.position.set(end.x, endGroundY + 50, end.z);
    beaconColumn.renderOrder = 4;
    group.add(beaconColumn);

    scene.add(group);
    guide.group = group;
    return guide;
  }

  function needsReplan(guide, pos) {
    if (!guide) return true;
    if (guide.blocked) {
      if (guide.zoneKey !== zoneKey) return true;
      const start = terrain.project(guide.start.lon, guide.start.lat);
      return Math.hypot(pos.x - start.x, pos.z - start.z) >= 16;
    }
    if (guide.zoneKey === zoneKey) return false;
    const invalid = guide.path.some((end, i) => {
      if (!i) return false;
      const start = guide.path[i - 1];
      return segmentHitsNoFlyZones(zones, start.lat, start.lon, end.lat, end.lon);
    });
    if (!invalid) guide.zoneKey = zoneKey;
    return invalid;
  }

  function update(drone, elapsed) {
    const target = targets.get(drone?.id);
    if (visibleGroup) visibleGroup.visible = false;
    visibleGroup = null;
    if (!target || !zones) return false;

    let guide = guides.get(drone.id);
    if (needsReplan(guide, drone.pos)) {
      if (guide) removeGuide(drone.id, guide);
      guide = buildGuide(drone.pos, target);
      guides.set(drone.id, guide);
    }
    if (guide.group) {
      const { dashPeriod, wavePeriod, waveSpeed } = computeRouteDashMetrics(guide.length);
      visibleGroup = guide.group;
      visibleGroup.visible = true;
      sharedDashPeriod.value = dashPeriod;
      sharedWavePeriod.value = wavePeriod;
      sharedWaveSpeed.value = waveSpeed;
      sharedTime.value = elapsed;
    }
    return guide.blocked;
  }

  return { setSnapshot, update };
}
