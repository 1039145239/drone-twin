import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import './streamBus.js';
import { createTerrain } from './geo/terrain.js';
import { createNetwork } from './scene/routes.js';
import { createFleet } from './scene/fleet.js';
import { createAutoFlightRoutes } from './scene/autoFlightRoutes.js';
import { createManualFlightRoutes } from './scene/manualFlightRoutes.js';
import { createLandTransferRoutes } from './scene/landTransferRoutes.js';
import { selectManualFlightDrone } from './geo/manualFlightLeg.mjs';
import { createLabels } from './scene/labels.js';
import { createGreenhouseCluster } from './scene/greenhouse.js';
import { createBuildings3D } from './scene/buildings3d.js';
import { createHouseAt } from './scene/house.js';
import { createScenery } from './scene/scenery.js';
import { createGlbBuildings } from './scene/glbBuildings.js';
import { detectRoofs } from './geo/roofs.js';
import { mountPanels } from './ui/panels.js';
import { showAlert } from './react/utils/dialog.ts';
import { canControlSpeed, ensureAdminAuthenticated, bindUserBarEvents } from './ui/authAdmin.js';
import { createNfzController } from './ui/nfzController.js';
import { createCameraController } from './ui/cameraController.js';
import { mountReactOverlay, twinStore } from './react/mountReact.tsx';


const canvas = document.getElementById('scene');
const loading = document.getElementById('loading');

window.addEventListener('error', (event) => {
  if (event.message) console.error('[desktop] runtime error', event.error ?? event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error('[desktop] unhandled rejection', event.reason);
});

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();

// 天空：竖向渐变（天顶 → 地平线薄雾），让地形边缘溶进空气里而不是浮在黑板上
function makeSkyTexture() {
  const c = document.createElement('canvas');
  c.width = 2;
  c.height = 512;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0.0, '#6f9dc4');
  grad.addColorStop(0.45, '#a9c3d6');
  grad.addColorStop(0.75, '#cfdde6');
  grad.addColorStop(1.0, '#e2eaee');
  g.fillStyle = grad;
  g.fillRect(0, 0, 2, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
scene.background = makeSkyTexture();
scene.fog = new THREE.FogExp2(0xd3dee7, 0.000032);

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 5, 60000);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 30;
controls.maxDistance = 5000;
controls.maxPolarAngle = Math.PI * 0.4;

// 后处理已关闭：直接渲染，帧率优先

let terrain = null;
let network = null;
let buildings3d = null;
let scenery = null;
let glbBuildings = null;
let fleet = null;
let autoFlightRoutes = null;
let manualFlightRoutes = null;
let landTransferRoutes = null;
let labels = null;
let panels = null;
let clockOffset = 0;

const droneLabels = new Map();

function updateDroneLabels(placed) {
  if (!labels || !placed) return;

  // 只给最近的 4 架挂在飞的标签，避免糊屏
  const moving = placed.filter((d) => d.status === 'enroute' || d.status === 'returning');
  const ranked = moving
    .map((d) => ({ d, dist: d.pos.distanceTo(camera.position) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 4)
    .map((x) => x.d.id);
  const keep = new Set(ranked);

  for (const d of placed) {
    let h = droneLabels.get(d.id);
    if (!h) {
      h = labels.add(d.id, d.pos.clone(), { cls: 'label-drone', maxDist: 4200, minDist: 0, offsetY: 12 });
      droneLabels.set(d.id, h);
    }
    h.pos.copy(d.pos);
    const isMoving = d.status === 'enroute' || d.status === 'returning';
    h.hidden = !isMoving || !keep.has(d.id);
    if (isMoving) {
      const txt = d.id + ' → ' + (d.toId || '—') + '  ' + Math.round(d.battery) + '%';
      if (h.el.textContent !== txt) h.el.textContent = txt;
    }
  }
}

function setText(id, v) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(v);
}

const urlRole = (new URLSearchParams(location.search).get('role') || 'C').toUpperCase();
const initialRole = ['A', 'B', 'C', 'D'].includes(urlRole) ? urlRole : 'C';


const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const coordEl = document.getElementById('coord');


let placingHouse = false;
const nfz = createNfzController({
  THREE,
  scene,
  canvas,
  camera,
  raycaster,
  ndc,
  getTerrain: () => terrain,
  stopPlacingHouse: () => { placingHouse = false; },
});
const cam = createCameraController({
  THREE,
  scene,
  canvas,
  camera,
  controls,
  raycaster,
  ndc,
  getTerrain: () => terrain,
  getFleet: () => fleet,
  isPlacingNfz: () => nfz.isPlacing(),
  onStopNfzDrawing: () => nfz.stopDrawing(),
});

const latestZoneByDrone = new Map();

function connectSnapshotStream() {
  let first = true;
  const handleSnap = (snap) => {
    try {
      const offset = snap.ts - Date.now();
      if (first) {
        clockOffset = offset;
        first = false;
      } else {
        clockOffset = clockOffset * 0.92 + offset * 0.08;
      }
      fleet?.push(snap);
      autoFlightRoutes?.setSnapshot(snap);
      manualFlightRoutes?.setSnapshot(snap);
      landTransferRoutes?.setSnapshot(snap);
      setText('stat-drones', snap.moving ?? snap.count ?? 0);
      lastConflicts = snap.conflicts || [];
      latestZoneByDrone.clear();
      const nfzIntruders = [];
      for (const d of snap.drones || []) {
        if (d.nfzZoneName) latestZoneByDrone.set(d.id, d.nfzZoneName);
        if (d.manual && d.offRoute) nfzIntruders.push(d);
      }
      if (terrain) {
        nfz.updateNoFlyZones(snap.noflyZones || []);
      }
      const nfzWarnEl = document.getElementById('nfz-warn-banner');
      if (nfzWarnEl) {
        nfzWarnEl.classList.toggle('on', nfzIntruders.length > 0);
        if (nfzIntruders.length > 0) {
          const desc = nfzIntruders
            .map((d) => `${d.id} 已进入「${d.nfzZoneName || '禁飞空域'}」`)
            .join(' ｜ ');
          nfzWarnEl.textContent = `⚠ 手动飞行禁飞区告警 · ${desc}（请立即操纵驶离）`;
        }
      }
      const meltEl = document.getElementById('meltdown-banner');
      if (meltEl) {
        meltEl.classList.toggle('on', !!snap.weatherMeltdown?.active);
        if (snap.weatherMeltdown?.active) {
          const w = snap.weatherMeltdown;
          const status = { alert: '等待下发降级工单', issued: '等待 D 岗规划路线', planned: '路线已规划，待同步时效', published: '陆运时效已同步' };
          const title = '⛈ 气象熔断 · 就近备降 · ' + (w.freightCount ? status[w.stage] : '暂无待转运订单');
          if (meltEl.firstChild?.textContent !== title) {
            const detail = document.createElement('span');
            detail.textContent = '阵风12米/秒，超过低空作业任务10米/秒的熔断阈值';
            meltEl.replaceChildren(title, detail);
          }
        }
      }
      panels?.setSnapshot(snap);
      twinStore.setSnapshot(snap);
      if (!speedPending) displaySpeed(snap.timeScale || 1);
    } catch (e) {
      console.warn('snapshot parse fail', e);
    }
  };

  if (window.DroneStreamBus) {
    window.DroneStreamBus.subscribe(handleSnap);
  } else {
    const es = new EventSource('/api/stream');
    es.onmessage = (ev) => handleSnap(JSON.parse(ev.data));
  }
}

async function init(currentUser) {
  panels = mountPanels(document.getElementById('console'), currentUser);
  panels.setRole(initialRole);
  connectSnapshotStream();

  // 1. 地形（彭城坝 z16 影像 + z15 高程）
  const loadingText = document.getElementById('loading-text');
  const loadingBar = document.getElementById('loading-bar');
  const loadingPct = document.getElementById('loading-pct');
  const loadProgress = {};
  terrain = await createTerrain(scene, (layer, done, total) => {
    loadProgress[layer] = { done, total };
    let sumDone = 0;
    let sumTotal = 0;
    for (const k of Object.keys(loadProgress)) {
      sumDone += loadProgress[k].done;
      sumTotal += loadProgress[k].total;
    }
    const pct = sumTotal ? Math.min(99, Math.round((sumDone / sumTotal) * 100)) : 0;
    if (loadingText) loadingText.textContent = `载入彭城坝${layer} ${done}/${total}`;
    else if (loading) loading.textContent = `载入彭城坝${layer} ${done}/${total}`;
    if (loadingBar) loadingBar.style.width = `${Math.max(6, pct)}%`;
    if (loadingPct) loadingPct.textContent = `${pct}%`;
  });

  terrain.mesh.receiveShadow = true;

  const { spanX, spanZ } = terrain;
  const half = Math.max(spanX, spanZ) / 2;

  // 2. 光与实时太阳阴影（自然对比度，均衡左右坡面冷暖）
  scene.add(new THREE.AmbientLight(0xc8d8e6, 0.34));
  scene.add(new THREE.HemisphereLight(0xdceaf6, 0x62574c, 1.0));
  const sun = new THREE.DirectionalLight(0xfffaf2, 1.62);
  sun.position.set(-half * 0.55, half * 1.05, half * 0.45);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const shadowExtent = half * 0.75;
  sun.shadow.camera.left = -shadowExtent;
  sun.shadow.camera.right = shadowExtent;
  sun.shadow.camera.top = shadowExtent;
  sun.shadow.camera.bottom = -shadowExtent;
  sun.shadow.camera.near = 50;
  sun.shadow.camera.far = half * 3.0;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.04;
  scene.add(sun);
  const rim = new THREE.DirectionalLight(0xd4e4f2, 0.52);
  rim.position.set(half * 0.75, half * 0.35, -half * 0.65);
  scene.add(rim);

  // 2.5 村名标签
  labels = createLabels(document.body);

  // 3. 圈地边界
  try {
    const cfgRes = await fetch('/api/config', { cache: 'no-store' });
    const { config } = await cfgRes.json();
    const boundary = config['geo.boundary'];
    if (Array.isArray(boundary)) {
      // 沿边界每隔一段采样地形高度，否则直线弦会飘在山谷上方
      const pts = [];
      const N = 24;
      for (let i = 0; i < boundary.length; i++) {
        const [lat1, lon1] = boundary[i];
        const [lat2, lon2] = boundary[(i + 1) % boundary.length];
        for (let k = 0; k < N; k++) {
          const t = k / N;
          const p = terrain.project(lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t);
          pts.push(new THREE.Vector3(p.x, terrain.sampleHeight(p.x, p.z) + 4, p.z));
        }
      }
      const curve = new THREE.CatmullRomCurve3(pts, true, 'catmullrom', 0);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, pts.length * 2, 3.2, 5, true),
        new THREE.MeshBasicMaterial({
          color: 0xffb020,
          transparent: true,
          opacity: 0.85,
          depthWrite: false,
        })
      );
      tube.renderOrder = 3;
      scene.add(tube);
    }
  } catch (e) {
    console.warn('boundary load fail', e);
  }

  // 3. 起降点：来自数据库，不撒点
  const vpRes = await fetch('/api/vertiports', { cache: 'no-store' });
  const { vertiports } = await vpRes.json();
  const projected = vertiports.map((v) => {
    const p = terrain.project(Number(v.lon), Number(v.lat));
    return { ...v, x: p.x, z: p.z };
  });
  const daily = projected.filter((v) => v.role !== 'standby');

  // 蔬菜大棚（P03 位置，示意布置）
  const p03 = projected.find((p) => p.id === 'P03');
  if (p03) placeGreenhouses(Number(p03.lon), Number(p03.lat));

  // 3.5 村名与起降点数据（先拉取，供乡村地标建筑与全区 3D 建筑避让与落位）
  let villages = [];
  let osmBuildings = [];
  try {
    const [vilRes, bldRes] = await Promise.all([
      fetch('/api/villages', { cache: 'no-store' }),
      fetch('/data/buildings.json', { cache: 'no-store' }).catch(() => null),
    ]);
    villages = (await vilRes.json()).villages || [];
    if (bldRes && bldRes.ok) {
      osmBuildings = (await bldRes.json()).elements || [];
    }
  } catch (e) {
    console.warn('villages/buildings load fail', e);
  }

  // 基于高清卫星图精确识别全区屋顶（积分图局部对比度 + 2×2 形态学滤波消除水泥路）
  const osmBoxes = [];
  for (const el of osmBuildings) {
    if (!el.geometry || el.geometry.length < 3) continue;
    let sx = 0, sz = 0;
    for (const pt of el.geometry) {
      const p = terrain.project(pt.lon, pt.lat);
      sx += p.x;
      sz += p.z;
    }
    osmBoxes.push({ x: sx / el.geometry.length, z: sz / el.geometry.length, r: 10 });
  }
  const detectedRoofs = detectRoofs(terrain, { excludePads: daily, osmBoxes });

  // 重点区域精细中国乡村建筑（严格落在起降点旁与村镇内真实卫星屋顶上）
  try {
    glbBuildings = await createGlbBuildings(scene, terrain, { vertiports: daily, villages, roofs: detectedRoofs });
  } catch (e) {
    console.warn('glbBuildings fail', e);
  }

  // 树木 + 全区川东北乡村 3D 建筑（严格一一对应卫星屋顶轮廓、朝向与瓦面色彩）
  try {
    scenery = createScenery(scene, terrain, {
      treeSpacing: 46,
      maxTrees: 1400,
      maxHouses: 2400,
      roofs: detectedRoofs,
      osmBuildings,
      excludeBoxes: glbBuildings?.placedBoxes || [],
      excludePads: daily,
    });
    console.log('[scenery] 树', scenery.treeCount, '卫星精准放房', scenery.houseCount);
  } catch (e) {
    console.warn('scenery fail', e);
  }

  network = createNetwork(scene, daily, terrain.sampleHeight);

  // 村名与起降点标签（紧贴真实地面点 + 针脚下锚点，消除高空视差斜偏）
  try {
    const villageCoords = [];
    for (const v of villages) {
      if (v.lon == null || v.lat == null) continue;
      const p = terrain.project(Number(v.lon), Number(v.lat));
      const gy = terrain.sampleHeight(p.x, p.z);
      villageCoords.push({ x: p.x, z: p.z });
      labels.add(v.name, new THREE.Vector3(p.x, gy + 4, p.z), {
        cls: v.level === 'landmark' ? 'label-landmark' : 'label-village',
        maxDist: 15000,
        anchor: '-100%',
        onClick: () => {
          cam.flyToPoint(p.x, gy + 20, p.z, 460);
          window.dispatchEvent(new CustomEvent('twin:village-select', { detail: { id: v.id, name: v.name } }));
        },
      });
    }
    const extraPortLandmarks = {
      P01: '彭城坝·砂石码头',
      P03: '彭城坝·蔬菜大棚',
      P04: '彭城镇',
    };
    for (const v of daily) {
      const gy = terrain.sampleHeight(v.x, v.z);
      const hasNearbyVillage = villageCoords.some((vc) => Math.hypot(vc.x - v.x, vc.z - v.z) < 120);
      if (extraPortLandmarks[v.id] && !hasNearbyVillage) {
        labels.add(extraPortLandmarks[v.id], new THREE.Vector3(v.x, gy + 4, v.z), {
          cls: 'label-village',
          maxDist: 15000,
          anchor: '-100%',
          onClick: () => cam.flyToPoint(v.x, gy + 15, v.z, 260),
        });
      }
      labels.add(v.id, new THREE.Vector3(v.x, gy + 2, v.z), {
        cls: 'label-port',
        maxDist: 2200,
        anchor: '0%',
        offsetPxY: 8,
        onClick: () => cam.flyToPoint(v.x, gy + 15, v.z, 260),
      });
    }
  } catch (e) {
    console.warn('village labels fail', e);
  }

  // 监听订单锚点与大屏多视角预设跳转
  // 仅显示本次补派的安全路径，收起订单或切换岗位时立即释放预览资源。
  const backupLayer = new THREE.Group();
  scene.add(backupLayer);
  window.addEventListener('twin:backup-route', ({ detail }) => {
    for (const mesh of backupLayer.children) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    backupLayer.clear();
    for (const [index, candidate] of (detail || []).entries()) {
      const points = [];
      for (const loc of candidate.previewPath || []) {
        const { x, z } = terrain.project(Number(loc.lon), Number(loc.lat));
        const point = new THREE.Vector3(x, terrain.sampleHeight(x, z) + 24, z);
        if (!points.length || point.distanceTo(points.at(-1)) > 0.1) points.push(point);
      }
      if (points.length < 2) continue;
      const path = new THREE.CurvePath();
      for (let i = 1; i < points.length; i++) path.add(new THREE.LineCurve3(points[i - 1], points[i]));
      const material = new THREE.MeshBasicMaterial({ color: index ? 0x52b7ff : 0x44ffbe,
        transparent: true, opacity: index ? 0.46 : 0.94, depthTest: false, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.TubeGeometry(path, 128, index ? 1.8 : 3, 6, false), material);
      mesh.renderOrder = 100 - index;
      backupLayer.add(mesh);
      if (index === 0) {
        const bounds = new THREE.Box3().setFromPoints(points);
        const center = bounds.getCenter(new THREE.Vector3());
        cam.exitFollow(true, { smooth: false });
        cam.flyToPoint(center.x, center.y, center.z, Math.max(400, bounds.getSize(new THREE.Vector3()).length() * 1.5));
      }
    }
  });
  window.addEventListener('twin:fly-port', (e) => {
    const pid = e?.detail?.portId;
    const pt = projected.find((x) => x.id === pid);
    if (pt) {
      cam.exitFollow(true, { smooth: false });
      cam.flyToPoint(pt.x, terrain.sampleHeight(pt.x, pt.z) + 20, pt.z, 340);
    }
  });
  window.addEventListener('twin:camera-preset', (e) => {
    const mode = e?.detail?.preset;
    cam.exitFollow();
    if (mode === 'overview') {
      cam.flyToPanorama();
    } else if (mode === 'hub') {
      const hub = projected.find((x) => x.id === 'P04') || projected[0];
      if (hub) cam.flyToPoint(hub.x, terrain.sampleHeight(hub.x, hub.z) + 24, hub.z, 360);
    } else if (mode === 'routes') {
      cam.flyToPoint(0, terrain.sampleHeight(0, 0) + 120, 0, Math.max(spanX, spanZ) * 0.42);
    } else if (mode === 'alert') {
      const latest = fleet?.latest?.drones || [];
      const bad = latest.find((d) => d.status === 'fault' || d.offRoute || d.battery < 25 || d.status === 'enroute');
      if (bad) {
        const pt = terrain.project(bad.lon, bad.lat);
        cam.flyToPoint(pt.x, terrain.sampleHeight(pt.x, pt.z) + (bad.alt || 20), pt.z, 260);
      } else {
        cam.flyToPoint(0, terrain.sampleHeight(0, 0) + 60, 0, 700);
      }
    }
  });

  // 4. 机队：数量来自数据库
  fleet = createFleet(scene, 64);
  fleet.routeGroup.visible = false;
  autoFlightRoutes = createAutoFlightRoutes(scene, terrain);
  autoFlightRoutes.setSnapshot(twinStore.getState().snapshot);
  manualFlightRoutes = createManualFlightRoutes(scene, projected, terrain);
  manualFlightRoutes.setSnapshot(twinStore.getState().snapshot);
  landTransferRoutes = createLandTransferRoutes(scene, projected, terrain);
  landTransferRoutes.setSnapshot(twinStore.getState().snapshot);
  const droneRes = await fetch('/api/drones', { cache: 'no-store' });
  const { drones } = await droneRes.json();

  // 6. HUD
  setText('stat-drones', drones.length);
  setText('stat-routes', network.routes.length);
  setText('stat-hubs', daily.length);

  const sub = document.querySelector('.brand p');
  if (sub) sub.textContent = 'PENGCHENGBA · 3.65 km² · T100S';

  // 7. 相机（高空总览起位 → 预热首帧 WebGL 着色器 → 平滑俯冲进入彭城坝全景，配合界面阶梯入场）
  const initView = cam.getPanoramaView();
  controls.target.copy(initView.target);
  camera.position.set(initView.pos.x + 340, initView.pos.y + 520, initView.pos.z + 280);
  controls.update();

  if (loadingBar) loadingBar.style.width = '100%';
  if (loadingPct) loadingPct.textContent = '100%';
  if (loadingText) loadingText.textContent = '场景就绪，正在进入…';
  loading?.classList.add('ready');

  // 遮罩完全覆盖时先预渲染一帧，避免首次编译着色器卡顿吃掉入场过渡动画
  renderer.render(scene, camera);

  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 180)));
  });

  requestAnimationFrame(() => {
    loading?.classList.add('done');
    cam.animateCameraTo(initView.pos, initView.target, 1380, 'easeOut');
    setTimeout(() => {
      document.body.classList.remove('scene-preload');
      document.body.classList.add('scene-entering');
    }, 90);
    setTimeout(() => document.body.classList.remove('scene-entering'), 1600);
    setTimeout(() => loading?.remove(), 950);
  });
}

// 鼠标指哪，显示经纬度（标点用，航天 HUD 胶囊样式）
let coordLonEl = null;
let coordLatEl = null;
function ensureCoordReadout() {
  if (!coordEl) return false;
  if (coordEl.dataset.mode === 'gps' && coordLonEl && coordLatEl && coordEl.contains(coordLonEl)) {
    return true;
  }
  coordEl.textContent = '';
  coordEl.dataset.mode = 'gps';

  const dot = document.createElement('span');
  dot.className = 'coord-dot';

  const lonWrap = document.createElement('span');
  lonWrap.className = 'coord-item';
  const lonTag = document.createElement('i');
  lonTag.textContent = 'E';
  coordLonEl = document.createElement('b');
  lonWrap.append(lonTag, coordLonEl);

  const sep = document.createElement('span');
  sep.className = 'coord-sep';

  const latWrap = document.createElement('span');
  latWrap.className = 'coord-item';
  const latTag = document.createElement('i');
  latTag.textContent = 'N';
  coordLatEl = document.createElement('b');
  latWrap.append(latTag, coordLatEl);

  coordEl.append(dot, lonWrap, sep, latWrap);
  return true;
}

canvas.addEventListener('mousemove', (e) => {
  if (!terrain) return;
  const rect = canvas.getBoundingClientRect();
  ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrain.mesh, true)[0];
  if (hit && coordEl) {
    const g = terrain.unproject(hit.point.x, hit.point.z);
    if (ensureCoordReadout()) {
      coordLonEl.textContent = `${g.lon.toFixed(5)}°`;
      coordLatEl.textContent = `${g.lat.toFixed(5)}°`;
    }
    coordEl.classList.add('on');
  } else if (coordEl) {
    coordEl.classList.remove('on');
  }
});

canvas.addEventListener('mouseleave', () => coordEl?.classList.remove('on'));

// 实时数据抽屉（复用 /debug.html，不重复实现一套表格）
const drawer = document.getElementById('drawer');
const drawerFrame = document.getElementById('drawer-frame');
const drawerBtn = document.getElementById('drawer-btn');
const drawerClose = document.getElementById('drawer-close');

function toggleDrawer(force) {
  if (!drawer || !window.__adminUser?.isSuper) return;
  const open = force != null ? force : !drawer.classList.contains('open');
  drawer.classList.toggle('open', open);
  if (open && drawerFrame && !drawerFrame.src) drawerFrame.src = '/debug.html';
}

drawerBtn?.addEventListener('click', () => toggleDrawer());
drawerClose?.addEventListener('click', () => toggleDrawer(false));
drawer?.addEventListener('click', (e) => {
  if (e.target === drawer) toggleDrawer(false);
});

function isTypingOrManual(e) {
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return !!window.__manualFlightActive;
}

window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape') toggleDrawer(false);
});

window.addEventListener('resize', () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);

});

const clock = new THREE.Clock();
const speedButtons = document.querySelectorAll('#sim-speed-bar button[data-scale]');
let speedPending = false;
function displaySpeed(scale) {
  for (const btn of speedButtons) {
    const active = Number(btn.dataset.scale) === scale;
    btn.classList.toggle('on', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

speedButtons.forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (speedPending || !canControlSpeed(window.__adminUser)) return;
    speedPending = true;
    speedButtons.forEach(button => { button.disabled = true; });
    try {
      const res = await fetch('/api/sim/speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scale: Number(btn.dataset.scale) }),
      });
      const result = await res.json();
      if (!res.ok || !result.ok) throw new Error(result.error || '请重试');
      displaySpeed(result.timeScale);
    } catch (error) {
      displaySpeed(twinStore.getState().snapshot?.timeScale || 1);
      void showAlert(error.message || '请检查网络后重试', { title: '倍速切换失败', tone: 'warn' });
    } finally {
      speedPending = false;
      speedButtons.forEach(button => { button.disabled = false; });
    }
  });
});

// 相机飞向某个世界坐标 / 全区全景过渡
let lastLabelAt = 0;
let fpsFrames = 0;
let fpsAt = performance.now();

// ---------------- 建筑点选：点哪栋，哪栋立起来 ----------------
const placedHouses = [];
const HOUSE_KEY = 'twin.houses.v2';

function saveHouses() {
  try {
    localStorage.setItem(
      HOUSE_KEY,
      JSON.stringify(placedHouses.map((h) => ({ lon: h.lon, lat: h.lat, w: h.w, d: h.d, h: h.h, yaw: h.yaw })))
    );
  } catch (e) {
    /* ignore */
  }
}

function addHouse(lon, lat, opts = {}) {
  const w = opts.w ?? 9 + Math.random() * 5;
  const d = opts.d ?? 7 + Math.random() * 3;
  const h = opts.h ?? 3.2 + Math.random() * 1.6;
  const yaw = opts.yaw ?? (Math.random() - 0.5) * 0.5;
  const mesh = createHouseAt(scene, terrain, { lon, lat, w, d, h, yaw });
  placedHouses.push({ lon, lat, w, d, h, yaw, mesh });
  return mesh;
}

function undoHouse() {
  const h = placedHouses.pop();
  if (h && h.mesh) {
    scene.remove(h.mesh);
    h.mesh.geometry.dispose();
  }
  saveHouses();
}

function loadHouses() {
  try {
    const raw = localStorage.getItem(HOUSE_KEY);
    if (!raw) return;
    for (const h of JSON.parse(raw)) addHouse(h.lon, h.lat, h);
    console.log('[houses] 恢复', placedHouses.length, '栋');
  } catch (e) {
    /* ignore */
  }
}

canvas.addEventListener('click', (e) => {
  if (!placingHouse || !terrain) return;
  const rect = canvas.getBoundingClientRect();
  ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrain.mesh, true)[0];
  if (!hit) return;
  const g = terrain.unproject(hit.point.x, hit.point.z);
  addHouse(g.lon, g.lat);
  saveHouses();
  const el2 = document.getElementById('coord');
  if (el2) {
    el2.textContent = '已放第 ' + placedHouses.length + ' 栋　（Z 撤销）';
    el2.classList.add('on');
  }
});

window.addEventListener('keydown', (e) => {
  if (isTypingOrManual(e)) return;
  if (e.code === 'KeyV' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    placingHouse = !placingHouse;
    canvas.style.cursor = placingHouse ? 'crosshair' : '';
    const el2 = document.getElementById('coord');
    if (el2) {
      el2.textContent = placingHouse ? '建筑模式：点地面上的房子放一栋（Z 撤销）' : '';
      el2.classList.toggle('on', placingHouse);
    }
  }
  if (e.code === 'KeyZ' && !e.ctrlKey && !e.metaKey) {
    if (nfz.isPlacing()) nfz.undoPoint();
    else undoHouse();
  }
});

// 蔬菜大棚集群（场景初始布置）
let gh = null;

function placeGreenhouses(lon, lat) {
  if (gh && gh.group) {
    scene.remove(gh.group);
  }
  gh = createGreenhouseCluster(scene, terrain, {
    lon, lat, cols: 6, rows: 2, width: 8, height: 3, length: 52,
  });
  gh.lon = lon;
  gh.lat = lat;
}

window.addEventListener('keydown', (e) => {
  if (isTypingOrManual(e)) return;
  if (e.code === 'KeyB') {
    if (scenery) scenery.houses.visible = !scenery.houses.visible;
    if (glbBuildings) glbBuildings.group.visible = !glbBuildings.group.visible;
  }
  if (e.code === 'KeyT' && scenery) {
    scenery.trees.visible = !scenery.trees.visible;
  }
});

// 冲突连线
const conflictGeo = new THREE.BufferGeometry();
conflictGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(16 * 3), 3));
const conflictLines = new THREE.LineSegments(
  conflictGeo,
  new THREE.LineBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.95 })
);
conflictLines.frustumCulled = false;
conflictGeo.setDrawRange(0, 0);
scene.add(conflictLines);
let lastConflicts = [];

function renderFrame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  if (network) network.update(clock.elapsedTime);
  if (landTransferRoutes) landTransferRoutes.update(clock.elapsedTime);

  if (fleet && terrain) {
    const renderTs = Date.now() + clockOffset - 150;
    const placed = fleet.update(renderTs, terrain.project, terrain.sampleHeight, camera.position);
    const { role, bManualDroneId, selectedDroneId } = twinStore.getState();
    const manualDrone = role === 'D' ? selectManualFlightDrone(placed, bManualDroneId, selectedDroneId) : null;
    twinStore.setBManualRouteBlocked(manualFlightRoutes.update(manualDrone, clock.elapsedTime));
    network.routeGroup.visible = !manualDrone;
    fleet.routeGroup.visible = false;
    autoFlightRoutes.update(placed, clock.elapsedTime, { selectedId: selectedDroneId, visible: !manualDrone });
    nfz.setDetourRoutesVisible(false);
    updateDroneLabels(placed);

    // 冲突连线
    let ci = 0;
    for (const c of lastConflicts) {
      const A = placed.find((p) => p.id === c.a);
      const B = placed.find((p) => p.id === c.b);
      if (!A || !B || ci >= 16) continue;
      conflictGeo.attributes.position.setXYZ(ci * 2, A.pos.x, A.pos.y, A.pos.z);
      conflictGeo.attributes.position.setXYZ(ci * 2 + 1, B.pos.x, B.pos.y, B.pos.z);
      ci++;
    }
    conflictGeo.setDrawRange(0, ci * 2);
    conflictGeo.attributes.position.needsUpdate = true;


    cam.updateFrame(placed, dt, latestZoneByDrone);
  } else {
    cam.updateFrame(null, dt, latestZoneByDrone);
  }

  // FPS 统计
  fpsFrames++;
  const nowFps = performance.now();
  if (nowFps - fpsAt > 500) {
    const el3 = document.getElementById('fps');
    if (el3) el3.textContent = Math.round((fpsFrames * 1000) / (nowFps - fpsAt)) + ' fps';
    fpsFrames = 0;
    fpsAt = nowFps;
  }

  controls.update();
  cam.clampAfterControlsUpdate();
  camera.updateMatrixWorld();
  {
    const camDx = controls.target.x - camera.position.x;
    const camDz = controls.target.z - camera.position.z;
    if (camDx * camDx + camDz * camDz > 1e-6) {
      window.__twinCamHeadingDeg = (Math.atan2(camDx, -camDz) * 180 / Math.PI + 360) % 360;
    }
  }
  if (labels) {
    labels.update(camera, window.innerWidth, window.innerHeight);
  }
  renderer.render(scene, camera);
  if (typeof window.__d3dMirrorCb === 'function') {
    window.__d3dMirrorCb(renderer.domElement);
  }
}

canvas.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  renderer.setAnimationLoop(null);
});
canvas.addEventListener('webglcontextrestored', () => {
  clock.getDelta();
  renderer.setAnimationLoop(renderFrame);
});
renderer.setAnimationLoop(renderFrame);

(async function bootstrap() {
  mountReactOverlay(document.getElementById('react-root'));
  const currentUser = await ensureAdminAuthenticated();
  window.__adminUser = currentUser;
  twinStore.setAuthUser(currentUser);
  bindUserBarEvents(currentUser);
  await init(currentUser);
})().catch((err) => {
  console.error(err);
  document.body.classList.remove('scene-preload');
  if (loading) {
    loading.classList.remove('done');
    loading.classList.add('is-error');
    const txt = document.getElementById('loading-text');
    if (txt) txt.textContent = '加载失败：' + err.message;
    else loading.textContent = '加载失败：' + err.message;
  }
});
