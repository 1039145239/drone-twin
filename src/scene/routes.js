import * as THREE from 'three';
import { buildClearanceProfile } from '../geo/routeProfile.js';

export const ROUTE_RADIUS = 1.4;
export const ROUTE_RADIAL_SEGMENTS = 6;

/** 航线：密集采样地形并提前抬升越过山脊，保证不被山体遮挡 */
function buildCurve(a, b, rng, groundAt) {
  const prof = buildClearanceProfile(a.x, a.z, b.x, b.z, 40, groundAt, 98);
  const pts = [];
  for (let i = 0; i <= prof.steps; i++) {
    pts.push(new THREE.Vector3(prof.xs[i], prof.ys[i], prof.zs[i]));
  }
  return new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.5);
}

const routeVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const routeFragment = /* glsl */ `
  uniform float uTime;
  uniform vec3  uColor;
  uniform float uOpacity;
  varying vec2 vUv;

  void main() {
    float flow  = fract(vUv.x * 5.0 - uTime * 0.30);
    float pulse = smoothstep(0.0, 0.05, flow) * (1.0 - smoothstep(0.16, 0.40, flow));
    float base  = 0.20;
    float a = (base + pulse * 0.95) * uOpacity;
    gl_FragColor = vec4(uColor, a);
  }
`;

export function createNetwork(scene, vertiports, groundAt) {
  const rng = (() => {
    let s = 90210;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  })();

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

  const routes = [];
  const materials = [];

  for (const [i, j] of edges.slice(0, 26)) {
    const curve = buildCurve(vertiports[i], vertiports[j], rng, groundAt);
    const geo = new THREE.TubeGeometry(curve, 160, ROUTE_RADIUS, ROUTE_RADIAL_SEGMENTS, false);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0x0a6e94) },
        uOpacity: { value: 1.0 },
      },
      vertexShader: routeVertex,
      fragmentShader: routeFragment,
      transparent: true,
      depthWrite: false,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 2;
    routeGroup.add(mesh);
    materials.push(mat);

    routes.push({ curve, mesh, from: i, to: j });
  }

  return {
    group,
    routeGroup,
    routes,
    vertiports,
    update(elapsed) {
      for (const m of materials) m.uniforms.uTime.value = elapsed;
    },
  };
}




