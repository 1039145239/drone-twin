import { planSafePath, segmentHitsNoFlyZones } from '../../shared/nofly_path.mjs';
import { resolveManualFlightTarget } from '../geo/manualFlightLeg.mjs';
import { buildGuidanceProfile } from '../geo/guidanceProfile.mjs';
import {
  computePolylineArcLengths,
  computeRouteDashMetrics,
  smoothRouteCurvePoints,
} from '../geo/manualRouteGeometry.mjs';
import {
  ROUTE_PALETTES,
  createCorridorMaterialSet,
  buildCorridorVisualGroup,
  disposeCorridorGroup,
} from './routeVisualKit.js';
import { ROUTE_RADIUS } from './routes.js';

const CORE_RADIUS = ROUTE_RADIUS * 0.92;
const HALO_RADIUS = CORE_RADIUS * 1.98;

export function createManualFlightRoutes(scene, vertiports, terrain) {
  const ports = new Map();
  const portNames = new Map();
  for (const port of vertiports) {
    const point = [Number(port.lon), Number(port.lat)];
    ports.set(port.id, point);
    portNames.set(port.name, portNames.has(port.name) ? null : point);
  }

  const materials = createCorridorMaterialSet(ROUTE_PALETTES.manual);

  const targets = new Map();
  const guides = new Map();
  let zones = null;
  let zoneKey = '';
  let visibleGroup = null;

  function removeGuide(id, guide) {
    if (guide.group) {
      scene.remove(guide.group);
      disposeCorridorGroup(guide.group);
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
    const smoothed = smoothRouteCurvePoints(profile, terrain.sampleHeight, {
      sampleStepM: 5.5,
      controlStepM: 22,
      cornerFilletPasses: waypoints.length > 2 ? 2 : 1,
      elevationPasses: 68,
      minClearance: 20,
      lateralArcM: 0,
    });
    const { points, distances, totalLength, horizontalLength } = computePolylineArcLengths(smoothed);

    const guide = { key: target.key, start, zoneKey, path: plan.path, length: totalLength, blocked: false };
    if (totalLength <= 0.001 || points.length < 2) return guide;

    const group = buildCorridorVisualGroup({
      points,
      distances,
      totalLength,
      horizontalLength,
      waypoints,
      endPos: end,
      endGroundY,
      groundAt: terrain.sampleHeight,
      materials,
      coreRadius: CORE_RADIUS,
      haloRadius: HALO_RADIUS,
    });
    group.visible = false;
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
      materials.uniforms.uDashPeriod.value = dashPeriod;
      materials.uniforms.uWavePeriod.value = wavePeriod;
      materials.uniforms.uWaveSpeed.value = waveSpeed;
      materials.uniforms.uSplitDist.value = -1.0;
      materials.uniforms.uTime.value = elapsed;
    }
    return guide.blocked;
  }

  return { setSnapshot, update };
}
