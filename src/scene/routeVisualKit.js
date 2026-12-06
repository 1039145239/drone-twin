import * as THREE from 'three';
import {
  computeParallelTransportFrames,
  sampleChevronPlacements,
  findDetourCornerPoints,
} from '../geo/manualRouteGeometry.mjs';

export const TUBE_RADIAL_SEGMENTS = 16;

export const ROUTE_PALETTES = {
  manual: {
    primary: 0x1ae882,
    edge: 0x045c36,
    highlight: 0xeafff5,
    chevron: 0x36f598,
    anchor: 0x3ef29b,
    detourNode: 0x80ffbe,
    flown: 0x1ae882,
  },
  autoEnroute: {
    primary: 0x20d4ff,
    edge: 0x055678,
    highlight: 0xe8fbff,
    chevron: 0x4de4ff,
    anchor: 0x45dcff,
    detourNode: 0x8ef2ff,
    flown: 0x19b5e6,
  },
  autoReturning: {
    primary: 0x4d9bff,
    edge: 0x123c7a,
    highlight: 0xe5f2ff,
    chevron: 0x70b4ff,
    anchor: 0x66adff,
    detourNode: 0xa3d0ff,
    flown: 0x3d82de,
  },
  autoPlanned: {
    primary: 0xffc247,
    edge: 0x7c4d06,
    highlight: 0xfff6dc,
    chevron: 0xffd26b,
    anchor: 0xffcc5c,
    detourNode: 0xffe49c,
    flown: 0xebb038,
  },
};

/**
 * 平行传输管道几何体：保留精确米制弧长 aDist 与径向法线 aRadial，
 * 供着色器做相机距离自适应粗细补偿与柱面高光/发光边缘渲染。
 */
export function buildCorridorTubeGeometry(points, distances, frames, radius, radialSegments = TUBE_RADIAL_SEGMENTS) {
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

/** 贴合山地的地面投影虚线带几何体，为自动与手动飞行提供统一水平对准参照。 */
export function buildGroundTrackGeometry(points, distances, groundAt, halfWidth = 2.1) {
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

/** 航线与地形之间的轻透高度引导幕墙，带水平法线供着色器在近距追尾/正对视角自动消隐。 */
export function buildAltitudeCurtainGeometry(points, distances, groundAt) {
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
export function buildChevronsGeometry(placements, { sizeScale = 1.0, lift = 0.6 } = {}) {
  if (!placements.length) return null;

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
    [0, 1, 2],
    [0, 2, 3],
    [0, 3, 5],
    [0, 5, 6],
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
      const lx = localVerts[k][0] * sizeScale;
      const ly = localVerts[k][1] * sizeScale;
      const lz = localVerts[k][2] * sizeScale;
      const ox = right.x * lx + up.x * ly + tangent.x * lz;
      const oy = right.y * lx + up.y * ly + tangent.y * lz;
      const oz = right.z * lx + up.z * ly + tangent.z * lz;

      const vIdx = baseV + k;
      positions[vIdx * 3] = pos.x + up.x * lift;
      positions[vIdx * 3 + 1] = pos.y + up.y * lift;
      positions[vIdx * 3 + 2] = pos.z + up.z * lift;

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
  uniform vec3 uFlownColor;
  uniform vec3 uEdgeColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uDashPeriod;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  uniform float uSplitDist;
  uniform float uOpacityScale;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float aa = clamp(fwidth(vDist / max(uDashPeriod, 1.0)) * 1.4, 0.02, 0.12);
    // 羽化流线虚线：尾端柔缓渐隐、前端饱满收束，呈现顺滑流动光丝而非生硬短管
    float tailFade = smoothstep(0.0, 0.24 + aa, phase);
    float headFade = 1.0 - smoothstep(0.50 - aa, 0.66 + aa, phase);
    float dash = tailFade * headFade;
    float tipBoost = smoothstep(0.28, 0.52, phase) * headFade;

    float aheadMask = uSplitDist < 0.0 ? 1.0 : smoothstep(uSplitDist - 12.0, uSplitDist + 10.0, vDist);

    // 沿飞行方向前进的彗星式流光波（亮头 + 柔拖尾）
    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float trail = smoothstep(0.36, 0.84, flow) * (1.0 - smoothstep(0.84, 0.985, flow));
    float head = smoothstep(0.72, 0.89, flow) * (1.0 - smoothstep(0.89, 0.985, flow));

    // 柔和柱面光晕：外缘自然羽化 + 中心柔亮光芯，减少生硬塑料管感
    float facing = abs(dot(normalize(vNormalWorld), normalize(vViewDir)));
    float rimSoft = smoothstep(0.08, 0.42, facing);
    float coreMask = smoothstep(0.22, 0.84, facing);
    vec3 plannedBody = mix(uEdgeColor, uColor, coreMask);
    vec3 plannedCore = mix(plannedBody, mix(uColor, uHighlightColor, 0.65), pow(facing, 2.2) * 0.48 + tipBoost * 0.16);
    vec3 plannedColor = mix(plannedCore, uHighlightColor, clamp(trail * 0.56 + head * 0.88, 0.0, 1.0));

    // 自动驾驶已飞段：连续柔和光带尾迹，渐隐回起点，突出前方待飞虚线
    vec3 flownBody = mix(uEdgeColor * 0.85, uFlownColor, coreMask * 0.88);
    float flownProgress = uSplitDist > 1.0 ? clamp(vDist / uSplitDist, 0.0, 1.0) : 1.0;
    float flownAlpha = (1.0 - aheadMask) * mix(0.22, 0.62, flownProgress) * rimSoft;
    float plannedAlpha = aheadMask * dash * rimSoft * clamp(0.84 + trail * 0.10 + head * 0.14, 0.0, 1.0);

    float alpha = (flownAlpha + plannedAlpha) * uOpacityScale;
    if (alpha < 0.015) discard;

    vec3 color = mix(flownBody, plannedColor, aheadMask);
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
  uniform float uSplitDist;
  uniform float uOpacityScale;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float aheadMask = uSplitDist < 0.0 ? 1.0 : smoothstep(uSplitDist - 8.0, uSplitDist + 10.0, vDist);
    if (aheadMask < 0.01) discard;

    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float dash = smoothstep(0.0, 0.24, phase) * (1.0 - smoothstep(0.48, 0.70, phase));
    if (dash < 0.01) discard;

    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.42, 0.86, flow) * (1.0 - smoothstep(0.86, 0.99, flow));

    float facing = abs(dot(normalize(vNormalWorld), normalize(vViewDir)));
    float softGlow = pow(facing, 2.2);
    float nearCalm = mix(0.32, 1.0, smoothstep(55.0, 210.0, vCamDist));
    vec3 color = mix(uColor, uHighlightColor, pulse * 0.68);
    float alpha = aheadMask * dash * softGlow * nearCalm * (0.20 + pulse * 0.34) * uOpacityScale;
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
  varying float vDist;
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
    vDist = aDist;
    vPulse = pulse;
    vCore = aCore;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const chevronFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHighlightColor;
  uniform float uSplitDist;
  uniform float uOpacityScale;
  varying float vDist;
  varying float vPulse;
  varying float vCore;

  void main() {
    float aheadMask = uSplitDist < 0.0 ? 1.0 : smoothstep(uSplitDist - 4.0, uSplitDist + 16.0, vDist);
    if (aheadMask < 0.015) discard;

    vec3 baseCol = mix(uColor * 0.88, mix(uColor, uHighlightColor, 0.56), vCore * 0.48);
    vec3 color = mix(baseCol, uHighlightColor, vPulse * 0.86);
    float alpha = clamp(0.76 + vCore * 0.14 + vPulse * 0.22, 0.0, 1.0) * aheadMask * uOpacityScale;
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
  uniform float uSplitDist;
  uniform float uOpacityScale;
  varying float vAcross;
  varying float vDist;

  void main() {
    float phase = fract(vDist / max(uDashPeriod, 1.0));
    float dash = smoothstep(0.0, 0.22, phase) * (1.0 - smoothstep(0.50, 0.68, phase));
    if (dash < 0.01) discard;

    float aheadMask = uSplitDist < 0.0 ? 1.0 : mix(0.26, 1.0, smoothstep(uSplitDist - 12.0, uSplitDist + 10.0, vDist));
    float edgeFade = 1.0 - smoothstep(0.35, 1.0, abs(vAcross));
    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.42, 0.86, flow) * (1.0 - smoothstep(0.86, 0.99, flow));
    vec3 color = mix(uColor * 0.74, uHighlightColor, pulse * 0.58);
    float alpha = dash * edgeFade * aheadMask * (0.32 + pulse * 0.24) * uOpacityScale;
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
  uniform float uSplitDist;
  uniform float uCurtainScale;
  varying float vV;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float aheadMask = uSplitDist < 0.0 ? 1.0 : smoothstep(uSplitDist - 8.0, uSplitDist + 12.0, vDist);
    float nearFade = smoothstep(85.0, 210.0, vCamDist);
    float angleFade = smoothstep(0.14, 0.48, abs(dot(normalize(vNormalWorld), normalize(vViewDir))));
    float visibility = aheadMask * nearFade * angleFade * uCurtainScale;
    if (visibility < 0.01) discard;

    float topBand = smoothstep(0.72, 1.0, vV);
    float botBand = 1.0 - smoothstep(0.0, 0.14, vV);
    float baseVeil = 0.018 + topBand * 0.072 + botBand * 0.045;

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
  uniform float uOpacityScale;
  varying vec2 vUv;

  void main() {
    float r = length(vUv * 2.0 - 1.0);
    if (r > 1.0) discard;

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
    gl_FragColor = vec4(color, intensity * 0.86 * uOpacityScale);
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
  uniform float uCurtainScale;
  varying vec2 vUv;

  void main() {
    float verticalFade = pow(1.0 - vUv.y, 1.75) * smoothstep(0.0, 0.08, vUv.y);
    float rise = fract(vUv.y * 3.0 - uTime * 0.65);
    float band = smoothstep(0.0, 0.14, rise) * (1.0 - smoothstep(0.14, 0.42, rise));
    vec3 color = mix(uColor, uHighlightColor, band * 0.65);
    float alpha = verticalFade * (0.20 + band * 0.34) * uCurtainScale;
    if (alpha < 0.008) discard;
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

const backboneTubeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uEdgeColor;
  uniform vec3 uHighlightColor;
  uniform float uTime;
  uniform float uWavePeriod;
  uniform float uWaveSpeed;
  uniform float uOpacity;
  varying float vDist;
  varying float vCamDist;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;

  void main() {
    float flow = fract((vDist - uTime * uWaveSpeed) / max(uWavePeriod, 1.0));
    float pulse = smoothstep(0.50, 0.85, flow) * (1.0 - smoothstep(0.85, 0.99, flow));
    float facing = abs(dot(normalize(vNormalWorld), normalize(vViewDir)));
    float rimSoft = smoothstep(0.08, 0.44, facing);
    vec3 bodyCol = mix(uEdgeColor, uColor, smoothstep(0.18, 0.82, facing));
    vec3 color = mix(bodyCol, uHighlightColor, pulse * 0.62 + pow(facing, 2.8) * 0.16);
    float alpha = (0.14 + pulse * 0.42) * rimSoft * uOpacity;
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

/** 静态骨干航网统一材质：与自动/手动走廊同源柱面着色与距离补偿，保持低饱和背景层次。 */
export function createBackboneMaterial(sharedTime, { wavePeriod = 260, waveSpeed = 48 } = {}) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0x1388b8) },
      uEdgeColor: { value: new THREE.Color(0x043852) },
      uHighlightColor: { value: new THREE.Color(0x88ebff) },
      uTime: sharedTime,
      uWavePeriod: { value: wavePeriod },
      uWaveSpeed: { value: waveSpeed },
      uOpacity: { value: 1.0 },
      uExpandScale: { value: 0.0010 },
      uMaxExpand: { value: 1.5 },
    },
    vertexShader: coreTubeVertex,
    fragmentShader: backboneTubeFragment,
    transparent: true,
    depthWrite: false,
  });
}

/** 创建一套完整的统一走廊材质集合，自动飞行与手动操控共用同一套着色器体系。 */
export function createCorridorMaterialSet(palette, { sharedTime, expandScale = 0.0021, maxExpand = 3.1, haloExpandScale = 0.0034, haloMaxExpand = 5.2 } = {}) {
  const uTime = sharedTime ?? { value: 0 };
  const uDashPeriod = { value: 34 };
  const uWavePeriod = { value: 160 };
  const uWaveSpeed = { value: 84 };
  const uSplitDist = { value: -1.0 };
  const uOpacityScale = { value: 1.0 };
  const uCurtainScale = { value: 1.0 };

  const primaryColor = new THREE.Color(palette.primary);
  const flownColor = new THREE.Color(palette.flown ?? palette.primary);
  const edgeColor = new THREE.Color(palette.edge);
  const highlightColor = new THREE.Color(palette.highlight);

  const core = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uFlownColor: { value: flownColor },
      uEdgeColor: { value: edgeColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uDashPeriod,
      uWavePeriod,
      uWaveSpeed,
      uSplitDist,
      uOpacityScale,
      uExpandScale: { value: expandScale },
      uMaxExpand: { value: maxExpand },
    },
    vertexShader: coreTubeVertex,
    fragmentShader: coreTubeFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const halo = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uDashPeriod,
      uWavePeriod,
      uWaveSpeed,
      uSplitDist,
      uOpacityScale,
      uExpandScale: { value: haloExpandScale },
      uMaxExpand: { value: haloMaxExpand },
    },
    vertexShader: coreTubeVertex,
    fragmentShader: haloTubeFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
  });

  const chevron = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(palette.chevron) },
      uHighlightColor: { value: highlightColor },
      uTime,
      uWavePeriod,
      uWaveSpeed,
      uSplitDist,
      uOpacityScale,
    },
    vertexShader: chevronVertex,
    fragmentShader: chevronFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const ground = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uDashPeriod,
      uWavePeriod,
      uWaveSpeed,
      uSplitDist,
      uOpacityScale,
    },
    vertexShader: groundTrackVertex,
    fragmentShader: groundTrackFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const curtain = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uWavePeriod,
      uWaveSpeed,
      uSplitDist,
      uCurtainScale,
    },
    vertexShader: curtainVertex,
    fragmentShader: curtainFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const beaconRing = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uOpacityScale,
    },
    vertexShader: beaconRingVertex,
    fragmentShader: beaconRingFragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const beaconColumn = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: primaryColor },
      uHighlightColor: { value: highlightColor },
      uTime,
      uCurtainScale,
    },
    vertexShader: beaconColumnVertex,
    fragmentShader: beaconColumnFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const anchorRing = new THREE.MeshBasicMaterial({
    color: palette.anchor,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const detourNode = new THREE.MeshBasicMaterial({
    color: palette.detourNode,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });

  return {
    uniforms: { uTime, uDashPeriod, uWavePeriod, uWaveSpeed, uSplitDist, uOpacityScale, uCurtainScale },
    core,
    halo,
    chevron,
    ground,
    curtain,
    beaconRing,
    beaconColumn,
    anchorRing,
    detourNode,
    dispose() {
      core.dispose();
      halo.dispose();
      chevron.dispose();
      ground.dispose();
      curtain.dispose();
      beaconRing.dispose();
      beaconColumn.dispose();
      anchorRing.dispose();
      detourNode.dispose();
    },
  };
}

/** 根据三维航线点列构建统一的走廊网格组（管道、泛光、3D箭头、地面投影、高度幕墙、起终点与绕飞信标）。 */
export function buildCorridorVisualGroup({
  points,
  distances,
  totalLength,
  horizontalLength,
  waypoints = null,
  endPos,
  endGroundY,
  groundAt,
  materials,
  coreRadius,
  haloRadius,
  chevronScale = 1.0,
  chevronSpacing = 78,
  groundHalfWidth = 2.2,
  includeStartRing = true,
  includeBeaconColumn = true,
  beaconSize = 92,
  beaconHeight = 96,
}) {
  const frames = computeParallelTransportFrames(points);
  const group = new THREE.Group();

  if (horizontalLength >= 2.0) {
    const curtainMesh = new THREE.Mesh(
      buildAltitudeCurtainGeometry(points, distances, groundAt),
      materials.curtain
    );
    curtainMesh.renderOrder = 3;
    group.add(curtainMesh);

    const groundMesh = new THREE.Mesh(
      buildGroundTrackGeometry(points, distances, groundAt, groundHalfWidth),
      materials.ground
    );
    groundMesh.renderOrder = 4;
    group.add(groundMesh);
  }

  const haloMesh = new THREE.Mesh(
    buildCorridorTubeGeometry(points, distances, frames, haloRadius, TUBE_RADIAL_SEGMENTS),
    materials.halo
  );
  haloMesh.renderOrder = 5;
  group.add(haloMesh);

  const coreMesh = new THREE.Mesh(
    buildCorridorTubeGeometry(points, distances, frames, coreRadius, TUBE_RADIAL_SEGMENTS),
    materials.core
  );
  coreMesh.renderOrder = 6;
  group.add(coreMesh);

  if (horizontalLength >= 24.0) {
    const chevronPlacements = sampleChevronPlacements(points, distances, totalLength, { spacing: chevronSpacing });
    const chevronGeo = buildChevronsGeometry(chevronPlacements, { sizeScale: chevronScale });
    if (chevronGeo) {
      const chevronMesh = new THREE.Mesh(chevronGeo, materials.chevron);
      chevronMesh.renderOrder = 7;
      group.add(chevronMesh);
    }
  }

  if (includeStartRing) {
    const startPt = points[0];
    const startRing = new THREE.Mesh(new THREE.RingGeometry(4.2, 6.2, 28), materials.anchorRing);
    startRing.rotation.x = -Math.PI / 2;
    startRing.position.set(startPt.x, startPt.y, startPt.z);
    startRing.renderOrder = 6;
    group.add(startRing);
  }

  if (Array.isArray(waypoints) && waypoints.length > 2) {
    const detourCorners = findDetourCornerPoints(points, distances, waypoints);
    for (const corner of detourCorners) {
      const node = new THREE.Mesh(new THREE.OctahedronGeometry(4.6, 0), materials.detourNode);
      node.position.set(corner.pos.x, corner.pos.y, corner.pos.z);
      node.renderOrder = 7;
      group.add(node);

      const cornerRing = new THREE.Mesh(new THREE.RingGeometry(7.2, 9.2, 24), materials.anchorRing);
      cornerRing.rotation.x = -Math.PI / 2;
      cornerRing.position.set(corner.pos.x, corner.pos.y, corner.pos.z);
      cornerRing.renderOrder = 7;
      group.add(cornerRing);
    }
  }

  const beaconRing = new THREE.Mesh(new THREE.PlaneGeometry(beaconSize, beaconSize), materials.beaconRing);
  beaconRing.rotation.x = -Math.PI / 2;
  beaconRing.position.set(endPos.x, endGroundY + 2.8, endPos.z);
  beaconRing.renderOrder = 4;
  group.add(beaconRing);

  if (includeBeaconColumn) {
    const beaconColumn = new THREE.Mesh(
      new THREE.CylinderGeometry(5.2, 9.0, beaconHeight, 20, 1, true),
      materials.beaconColumn
    );
    beaconColumn.position.set(endPos.x, endGroundY + beaconHeight * 0.5 + 2.0, endPos.z);
    beaconColumn.renderOrder = 4;
    group.add(beaconColumn);
  }

  return group;
}

export function disposeCorridorGroup(group) {
  if (!group) return;
  group.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
  });
}
