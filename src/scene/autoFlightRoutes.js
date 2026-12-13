import * as THREE from 'three';
import { segmentHitsNoFlyZones } from '../../shared/nofly_path.mjs';
import { buildClearanceProfile } from '../geo/routeProfile.js';
import { buildGuidanceProfile } from '../geo/guidanceProfile.mjs';
import {
  computePolylineArcLengths,
  computeRouteDashMetrics,
  projectPointOntoPolylineDistance,
  smoothRouteCurvePoints,
} from '../geo/manualRouteGeometry.mjs';
import {
  ROUTE_PALETTES,
  createCorridorMaterialSet,
  buildCorridorVisualGroup,
  disposeCorridorGroup,
} from './routeVisualKit.js';
import { ROUTE_RADIUS } from './routes.js';

const AUTO_LEG_SEGS = 64;
const AUTO_CORE_RADIUS = ROUTE_RADIUS * 0.80;
const AUTO_HALO_RADIUS = AUTO_CORE_RADIUS * 1.95;

const ACTIVE_AUTO_STATUSES = new Set(['enroute', 'returning', 'loading', 'takeoff', 'awaiting_b']);

function paletteKeyForStatus(status) {
  if (status === 'enroute') return 'autoEnroute';
  if (status === 'returning') return 'autoReturning';
  return 'autoPlanned';
}

function buildStraightProfilePoints(sPt, ePt, groundAt, cruiseAlt, startAlt = 26) {
  const prof = buildClearanceProfile(sPt.x, sPt.z, ePt.x, ePt.z, AUTO_LEG_SEGS, groundAt, Math.max(cruiseAlt, 98), startAlt);
  const out = [];
  for (let i = 0; i <= prof.steps; i++) {
    out.push({ x: prof.xs[i], y: prof.ys[i], z: prof.zs[i] });
  }
  return out;
}

/**
 * 自动驾驶与预备航段统一三维视觉走廊渲染器：
 * - 与 D 岗手动操控指引共享同一套立体管道、流光虚线、3D 航向箭头、地面投影、智能消隐高度幕墙与脉冲目标信标；
 * - 飞行中平滑切分「已飞柔和尾迹」与「前方待飞虚线 + 3D 箭头」，并统一接管禁飞区自动绕飞路径渲染；
 * - 按状态区分语义配色（自动配送青蓝 / 自动返航钴蓝 / 备飞与待 B 确认琥珀金），与手动操控翡翠绿清晰区分。
 */
export function createAutoFlightRoutes(scene, terrain) {
  const rootGroup = new THREE.Group();
  scene.add(rootGroup);

  const sharedTime = { value: 0 };
  const routeEntries = new Map();
  const latestSpecs = new Map();
  let activeZones = [];

  function removeEntry(id, entry) {
    if (!entry) return;
    if (entry.group) {
      rootGroup.remove(entry.group);
      disposeCorridorGroup(entry.group);
    }
    entry.materials?.dispose();
    routeEntries.delete(id);
  }

  function setSnapshot(snap) {
    if (Array.isArray(snap?.noflyZones)) {
      activeZones = snap.noflyZones.filter((z) => z.active);
    }
    latestSpecs.clear();
    for (const d of snap?.drones ?? []) {
      if (!ACTIVE_AUTO_STATUSES.has(d.status)) continue;
      const isMoving = d.status === 'enroute' || d.status === 'returning';
      const hasDetour = isMoving && Array.isArray(d.routeWaypoints) && d.routeWaypoints.length > 2;
      if (!hasDetour && (!d.legFrom || !d.legTo)) continue;

      const paletteKey = d.mergeIds?.length || d.chainedOrderIds?.length ? 'manual' : paletteKeyForStatus(d.status);
      const rawPath = hasDetour
        ? d.routeWaypoints
        : [d.legFrom, d.legTo];
      const pathSig = rawPath.map(([lon, lat]) => `${Number(lon).toFixed(5)},${Number(lat).toFixed(5)}`).join(';');
      const key = `${paletteKey}:${hasDetour ? 'detour' : 'leg'}:${pathSig}`;

      latestSpecs.set(d.id, {
        id: d.id,
        status: d.status,
        isMoving,
        hasDetour,
        paletteKey,
        rawPath,
        alt: Number(d.alt || 48),
        key,
      });
    }

    for (const [id, entry] of routeEntries) {
      if (!latestSpecs.has(id)) {
        removeEntry(id, entry);
      }
    }
  }

  function buildEntry(spec) {
    const waypoints = spec.rawPath.map(([lon, lat]) => terrain.project(Number(lon), Number(lat)));
    const startPt = waypoints[0];
    const endPt = waypoints.at(-1);
    const startGroundY = terrain.sampleHeight(startPt.x, startPt.z);
    const endGroundY = terrain.sampleHeight(endPt.x, endPt.z);

    const profile = spec.hasDetour
      ? buildGuidanceProfile(
          waypoints,
          startGroundY + Math.max(spec.alt, 48),
          endGroundY + 26,
          terrain.sampleHeight
        )
      : buildStraightProfilePoints(startPt, endPt, terrain.sampleHeight, spec.alt, spec.isMoving ? Math.max(26, spec.alt) : 26);

    // 与后端 pathfinding.js 一致的柔和侧向弧度（无绕飞且距离 > 140m 且弧顶不触禁飞区）
    let lateralArcM = 0;
    if (!spec.hasDetour) {
      const horizLen = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
      if (horizLen > 140) {
        const candidateArc = Math.min(16, horizLen * 0.03);
        const rx = -(endPt.z - startPt.z) / horizLen;
        const rz = (endPt.x - startPt.x) / horizLen;
        const midGeo = terrain.unproject(
          (startPt.x + endPt.x) * 0.5 + rx * candidateArc,
          (startPt.z + endPt.z) * 0.5 + rz * candidateArc
        );
        const [fromLon, fromLat] = spec.rawPath[0];
        const [toLon, toLat] = spec.rawPath[1];
        const hitsNfz =
          segmentHitsNoFlyZones(activeZones, Number(fromLat), Number(fromLon), midGeo.lat, midGeo.lon) ||
          segmentHitsNoFlyZones(activeZones, midGeo.lat, midGeo.lon, Number(toLat), Number(toLon));
        if (!hitsNfz) lateralArcM = candidateArc;
      }
    }

    const smoothed = smoothRouteCurvePoints(profile, terrain.sampleHeight, {
      sampleStepM: 5.5,
      controlStepM: 24,
      cornerFilletPasses: spec.hasDetour ? 2 : 1,
      elevationPasses: 72,
      minClearance: 22,
      lateralArcM,
    });

    const { points, distances, totalLength, horizontalLength } = computePolylineArcLengths(smoothed);
    if (totalLength <= 0.001 || points.length < 2) {
      return { key: spec.key, points: [], distances: [], totalLength: 0, group: null, materials: null };
    }

    const palette = ROUTE_PALETTES[spec.paletteKey] || ROUTE_PALETTES.autoEnroute;
    const materials = createCorridorMaterialSet(palette, {
      sharedTime,
      expandScale: 0.0017,
      maxExpand: 2.5,
      haloExpandScale: 0.0028,
      haloMaxExpand: 4.2,
    });
    const { dashPeriod, wavePeriod, waveSpeed } = computeRouteDashMetrics(totalLength);
    materials.uniforms.uDashPeriod.value = dashPeriod;
    materials.uniforms.uWavePeriod.value = wavePeriod;
    materials.uniforms.uWaveSpeed.value = waveSpeed;

    const group = buildCorridorVisualGroup({
      points,
      distances,
      totalLength,
      horizontalLength,
      waypoints: spec.hasDetour ? waypoints : null,
      endPos: endPt,
      endGroundY,
      groundAt: terrain.sampleHeight,
      materials,
      coreRadius: AUTO_CORE_RADIUS,
      haloRadius: AUTO_HALO_RADIUS,
      chevronScale: 0.86,
      chevronSpacing: 86,
      groundHalfWidth: 1.9,
      includeStartRing: false,
      includeBeaconColumn: true,
      beaconSize: 84,
      beaconHeight: 82,
    });

    rootGroup.add(group);
    return {
      key: spec.key,
      points,
      distances,
      totalLength,
      group,
      materials,
    };
  }

  function update(placed, elapsed, { selectedId = null, visible = true } = {}) {
    rootGroup.visible = visible;
    sharedTime.value = elapsed;
    if (!visible) return;

    const placedById = new Map((placed || []).map((d) => [d.id, d]));
    const activeCount = latestSpecs.size;

    for (const [id, spec] of latestSpecs) {
      let entry = routeEntries.get(id);
      if (!entry || entry.key !== spec.key) {
        if (entry) removeEntry(id, entry);
        entry = buildEntry(spec);
        routeEntries.set(id, entry);
      }
      if (!entry.group || !entry.materials) continue;

      const drone = placedById.get(id);
      const isFocused = selectedId ? id === selectedId : activeCount <= 2;
      const opacityScale = isFocused ? 0.96 : activeCount <= 2 ? 0.92 : 0.78;
      const curtainScale = isFocused ? 0.76 : activeCount <= 2 ? 0.56 : 0.28;

      entry.materials.uniforms.uOpacityScale.value = opacityScale;
      entry.materials.uniforms.uCurtainScale.value = curtainScale;

      if (spec.paletteKey !== 'manual' && spec.isMoving && drone?.pos) {
        const split = projectPointOntoPolylineDistance(drone.pos, entry.points, entry.distances);
        entry.materials.uniforms.uSplitDist.value = Math.max(0, Math.min(entry.totalLength, split));
      } else {
        entry.materials.uniforms.uSplitDist.value = -1.0;
      }
    }
  }

  return {
    group: rootGroup,
    setSnapshot,
    update,
  };
}
