import * as THREE from 'three';
import { resolveManualFlightLeg } from '../geo/manualFlightLeg.mjs';
import { buildClearanceProfile } from '../geo/routeProfile.js';

const LEG_SEGMENTS = 64;

export function createManualFlightRoutes(scene, vertiports, terrain) {
  const ports = new Map();
  const portNames = new Map();
  for (const port of vertiports) {
    const point = [Number(port.lon), Number(port.lat)];
    ports.set(port.id, point);
    portNames.set(port.name, portNames.has(port.name) ? null : point);
  }
  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  const material = new THREE.LineBasicMaterial({ color: 0x2be08a, toneMapped: false });
  const lines = new Map();
  const detours = new Map();

  function removeLine(id, line) {
    group.remove(line);
    line.geometry.dispose();
    lines.delete(id);
  }

  function setSnapshot(snap) {
    const orders = new Map((snap?.orders ?? []).map((order) => [order.id, order]));
    const displayed = new Set();
    const activeDetours = new Set();

    for (const drone of snap?.drones ?? []) {
      const { id, orderId, stage, routeWaypoints } = drone;
      const taskLeg = `${orderId}:${stage}`;
      if (drone.status === 'enroute' && routeWaypoints?.length > 2) {
        detours.set(id, { taskLeg, waypoints: routeWaypoints });
        activeDetours.add(id);
      }

      const leg = resolveManualFlightLeg(drone, orders.get(orderId), ports, portNames);
      if (!leg) continue;
      displayed.add(id);

      // 接管后遥测停止发送绕飞点，沿用同一任务航段最近一次收到的绕飞规划。
      const detour = detours.get(id);
      const waypoints = detour?.taskLeg === taskLeg ? detour.waypoints : null;
      if (waypoints) activeDetours.add(id);
      const key = `${leg.key}:${waypoints?.join(';') ?? ''}`;
      const current = lines.get(id);
      if (current?.key === key) continue;
      if (current) removeLine(id, current.line);

      let points;
      if (waypoints) {
        points = waypoints.map(([lon, lat], index) => {
          const { x, z } = terrain.project(lon, lat);
          const lift = index > 0 && index < waypoints.length - 1 ? 16 : 6;
          return new THREE.Vector3(x, terrain.sampleHeight(x, z) + Math.max(42, drone.alt || 0) + lift, z);
        });
      } else {
        const start = terrain.project(...leg.start);
        const end = terrain.project(...leg.end);
        const profile = buildClearanceProfile(start.x, start.z, end.x, end.z, LEG_SEGMENTS, terrain.sampleHeight, Math.max(98, drone.alt || 0));
        points = Array.from(profile.xs, (x, index) => new THREE.Vector3(x, profile.ys[index], profile.zs[index]));
      }

      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), material);
      group.add(line);
      lines.set(id, { key, line });
    }

    for (const [id, { line }] of lines) {
      if (!displayed.has(id)) removeLine(id, line);
    }
    for (const id of detours.keys()) {
      if (!activeDetours.has(id)) detours.delete(id);
    }
  }

  return { group, setSnapshot };
}
