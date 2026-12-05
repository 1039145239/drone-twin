import * as THREE from 'three';
import { planSafePath, segmentHitsNoFlyZones } from '../../shared/nofly_path.mjs';
import { resolveManualFlightTarget } from '../geo/manualFlightLeg.mjs';
import { buildGuidanceProfile } from '../geo/guidanceProfile.mjs';
import { ROUTE_RADIUS, ROUTE_RADIAL_SEGMENTS } from './routes.js';

const routeVertex = /* glsl */ `
  varying float vProgress;
  void main() {
    vProgress = uv.x;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const routeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uLength;
  uniform float uDashCycles;
  varying float vProgress;
  void main() {
    float dashPhase = fract(vProgress * uDashCycles);
    float dash = 1.0 - smoothstep(0.60, 0.67, dashPhase);
    if (dash < 0.01) discard;
    float flow = fract((vProgress * uLength - uTime * 40.0) / 144.0);
    float pulse = smoothstep(0.0, 0.4, flow) * (1.0 - smoothstep(0.4, 0.7, flow));
    vec3 color = mix(uColor * 0.76, vec3(0.56, 1.0, 0.74), pulse * 0.66);
    gl_FragColor = vec4(color, dash * (0.76 + pulse * 0.24));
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
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0x2be08a) },
      uTime: { value: 0 },
      uLength: { value: 0 },
      uDashCycles: { value: 0 },
    },
    vertexShader: routeVertex,
    fragmentShader: routeFragment,
    transparent: true,
    depthWrite: false,
  });

  const targets = new Map();
  const guides = new Map();
  let zones = null;
  let zoneKey = '';
  let visibleMesh = null;

  function removeGuide(id, guide) {
    if (guide.mesh) {
      scene.remove(guide.mesh);
      guide.mesh.geometry.dispose();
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
    const profile = buildGuidanceProfile(waypoints, pos.y, terrain.sampleHeight(end.x, end.z) + 2, terrain.sampleHeight);
    const points = profile.map(({ x, y, z }) => new THREE.Vector3(x, y, z));
    const curve = new THREE.CurvePath();
    for (let i = 1; i < points.length; i++) {
      if (points[i - 1].distanceToSquared(points[i]) > 1e-6) curve.add(new THREE.LineCurve3(points[i - 1], points[i]));
    }
    const length = curve.getLength();
    const guide = { key: target.key, start, zoneKey, path: plan.path, length, blocked: false };
    if (length <= 0.001) return guide;

    const geometry = new THREE.TubeGeometry(curve, Math.max(24, Math.ceil(length / 4)), ROUTE_RADIUS, ROUTE_RADIAL_SEGMENTS, false);
    guide.mesh = new THREE.Mesh(geometry, material);
    guide.mesh.renderOrder = 5;
    scene.add(guide.mesh);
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
    if (visibleMesh) visibleMesh.visible = false;
    visibleMesh = null;
    if (!target || !zones) return false;

    let guide = guides.get(drone.id);
    if (needsReplan(guide, drone.pos)) {
      if (guide) removeGuide(drone.id, guide);
      guide = buildGuide(drone.pos, target);
      guides.set(drone.id, guide);
    }
    if (guide.mesh) {
      visibleMesh = guide.mesh;
      visibleMesh.visible = true;
      material.uniforms.uLength.value = guide.length;
      material.uniforms.uDashCycles.value = Math.max(2, Math.round(guide.length / 36)) - 0.4;
      material.uniforms.uTime.value = elapsed;
    }
    return guide.blocked;
  }

  return { setSnapshot, update };
}
