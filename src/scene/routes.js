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

export function createNetwork(scene, vertiports, groundAt) {
  const group = new THREE.Group();
  scene.add(group);
  const routeGroup = new THREE.Group();
  group.add(routeGroup);

  // ---- 起降点标记 ----
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x0f7ba6,
    transparent: true,
    opacity: 0.75,
    depthWrite: false,
  });
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0x2fa8cf,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  for (const v of vertiports) {
    const gy = groundAt(v.x, v.z);

    const ring = new THREE.Mesh(new THREE.TorusGeometry(38, 1.4, 4, 48), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(v.x, gy + 2, v.z);
    group.add(ring);

    const ring2 = new THREE.Mesh(new THREE.TorusGeometry(20, 0.9, 4, 40), ringMat);
    ring2.rotation.x = -Math.PI / 2;
    ring2.position.set(v.x, gy + 3, v.z);
    group.add(ring2);

    const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, 150, 6, 1, true), beamMat);
    beam.position.set(v.x, gy + 75, v.z);
    group.add(beam);
  }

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

  const sharedTime = { value: 0 };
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
