import * as THREE from 'three';
import { nextDetourWaypoint, resolveManualFlightTarget } from '../geo/manualFlightLeg.mjs';
import { ROUTE_RADIUS, ROUTE_RADIAL_SEGMENTS } from './routes.js';

const routeVertex = /* glsl */ `
  attribute float routeOffset;
  varying float vDistance;
  void main() {
    vDistance = routeOffset + uv.y * length(instanceMatrix[1].xyz);
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`;

const routeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uPeriod;
  varying float vDistance;
  void main() {
    if (fract(vDistance / uPeriod) >= 2.0 / 3.0) discard;
    gl_FragColor = vec4(uColor, 1.0);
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
    uniforms: { uColor: { value: new THREE.Color(0x2be08a) }, uPeriod: { value: 36 } },
    vertexShader: routeVertex,
    fragmentShader: routeFragment,
  });

  function createMesh(capacity) {
    const geometry = new THREE.CylinderGeometry(ROUTE_RADIUS, ROUTE_RADIUS, 1, ROUTE_RADIAL_SEGMENTS, 1, true);
    geometry.setAttribute('routeOffset', new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1));
    const route = new THREE.InstancedMesh(geometry, material, capacity);
    route.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    route.frustumCulled = false;
    route.count = 0;
    scene.add(route);
    return route;
  }

  let mesh = createMesh(1);
  let detours = new Map();
  const targets = new Map();

  function pointAt([lon, lat], height) {
    const { x, z } = terrain.project(lon, lat);
    return new THREE.Vector3(x, terrain.sampleHeight(x, z) + height, z);
  }

  function setSnapshot(snap) {
    const orders = new Map((snap?.orders ?? []).map((order) => [order.id, order]));
    const nextDetours = new Map();
    targets.clear();

    for (const drone of snap?.drones ?? []) {
      const { id, orderId, stage, routeWaypoints } = drone;
      const taskLeg = `${orderId}:${stage}`;
      if (drone.status === 'enroute' && routeWaypoints?.length > 2) {
        const height = Math.max(42, drone.alt || 0);
        const points = routeWaypoints.map((point, index) => pointAt(point, height + (index === 0 ? 6 : 16)));
        nextDetours.set(id, { taskLeg, points });
      }

      const destination = resolveManualFlightTarget(drone, orders.get(orderId), ports, portNames);
      if (!destination) continue;

      // 接管期间遥测停止发送绕飞点，沿用当前任务航段最近的规划。
      const detour = detours.get(id);
      const waypoints = detour?.taskLeg === taskLeg ? detour.points : null;
      if (waypoints) nextDetours.set(id, detour);
      targets.set(id, { end: pointAt(destination, 2), waypoints });
    }
    detours = nextDetours;
  }

  const axis = new THREE.Vector3(0, 1, 0);
  const direction = new THREE.Vector3();
  const center = new THREE.Vector3();
  const scale = new THREE.Vector3(1, 1, 1);
  const rotation = new THREE.Quaternion();
  const transform = new THREE.Matrix4();

  function update(drone) {
    mesh.count = 0;
    const target = targets.get(drone?.id);
    if (!target) return;

    const { end, waypoints } = target;
    const start = drone.pos;
    const remaining = waypoints?.slice(nextDetourWaypoint(start, waypoints), -1) ?? [];
    const points = [start, ...remaining, end];
    if (points.length - 1 > mesh.instanceMatrix.count) {
      scene.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
      mesh = createMesh(points.length - 1);
    }

    const offsets = mesh.geometry.attributes.routeOffset;
    let distance = 0;
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1];
      const to = points[i];
      const length = direction.subVectors(to, from).length();
      if (length < 0.001) continue;
      rotation.setFromUnitVectors(axis, direction.divideScalar(length));
      center.lerpVectors(from, to, 0.5);
      scale.y = length;
      mesh.setMatrixAt(mesh.count, transform.compose(center, rotation, scale));
      offsets.setX(mesh.count, distance);
      mesh.count++;
      distance += length;
    }

    if (!mesh.count) return;
    // 首尾都落在实段，中途的间隔沿整条航线连续分布。
    material.uniforms.uPeriod.value = distance / (Math.max(2, Math.round(distance / 36)) - 0.4);
    mesh.instanceMatrix.needsUpdate = true;
    offsets.needsUpdate = true;
  }

  return { setSnapshot, update };
}
