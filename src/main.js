import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { createTerrain } from './geo/terrain.js?v=20261204-terrain1';
import { createNetwork } from './scene/routes.js';
import { createFleet } from './scene/fleet.js';
import { createLabels } from './scene/labels.js';
import { createGreenhouseCluster } from './scene/greenhouse.js';
import { createBuildings3D } from './scene/buildings3d.js';
import { createHouseAt } from './scene/house.js';
import { createScenery } from './scene/scenery.js';
import { createGlbBuildings } from './scene/glbBuildings.js';
import { detectRoofs } from './geo/roofs.js';
import { mountPanels } from './ui/panels.js?v=20261204-auth1';
import { ensureAdminAuthenticated, bindUserBarEvents } from './ui/authAdmin.js?v=20261204-auth1';

const canvas = document.getElementById('scene');
const loading = document.getElementById('loading');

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
controls.minDistance = 80;
controls.maxDistance = 12000;
controls.maxPolarAngle = Math.PI * 0.4;

// 后处理已关闭：直接渲染，帧率优先

let terrain = null;
let network = null;
let buildings3d = null;
let scenery = null;
let glbBuildings = null;
let fleet = null;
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
      setText('stat-drones', snap.moving ?? snap.count ?? 0);
      lastConflicts = snap.conflicts || [];
      latestZoneByDrone.clear();
      const nfzIntruders = [];
      for (const d of snap.drones || []) {
        if (d.nfzZoneName) latestZoneByDrone.set(d.id, d.nfzZoneName);
        if (d.manual && d.offRoute) nfzIntruders.push(d);
      }
      if (terrain) {
        updateNoFlyZones(snap.noflyZones || []);
        updateDetourRoutes(snap.drones || []);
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
          const b = snap.weatherMeltdown.landBatches?.[0];
          const extra = b ? ` · 转陆运进度 ${b.done}/${b.total} 单（预计 ${b.remainSec}s）` : '';
          meltEl.textContent = `⚠ 气象熔断 · 全部低空任务停飞返航${extra}`;
        }
      }
      panels?.setSnapshot(snap);
      const spdScale = snap.timeScale || 1;
      if (Date.now() - lastSpeedClickAt > 400) {
        document.querySelectorAll('#sim-speed-bar button[data-scale]').forEach((btn) => {
          btn.classList.toggle('on', Number(btn.dataset.scale) === spdScale);
        });
      }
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
    for (const v of villages) {
      if (v.lon == null || v.lat == null) continue;
      const p = terrain.project(Number(v.lon), Number(v.lat));
      const gy = terrain.sampleHeight(p.x, p.z);
      labels.add(v.name, new THREE.Vector3(p.x, gy + 4, p.z), {
        cls: v.level === 'landmark' ? 'label-landmark' : 'label-village',
        maxDist: 15000,
        anchor: '-100%',
        onClick: () => {
          flyToPoint(p.x, gy + 20, p.z, 460);
          window.dispatchEvent(new CustomEvent('twin:village-select', { detail: { id: v.id, name: v.name } }));
        },
      });
    }
    for (const v of daily) {
      const gy = terrain.sampleHeight(v.x, v.z);
      labels.add(v.id, new THREE.Vector3(v.x, gy + 2, v.z), {
        cls: 'label-port',
        maxDist: 2200,
        anchor: '0%',
        offsetPxY: 8,
        onClick: () => flyToPoint(v.x, gy + 15, v.z, 260),
      });
    }
  } catch (e) {
    console.warn('village labels fail', e);
  }

  // 监听订单锚点与大屏多视角预设跳转
  window.addEventListener('twin:fly-port', (e) => {
    const pid = e?.detail?.portId;
    const pt = projected.find((x) => x.id === pid);
    if (pt) {
      flyToPoint(pt.x, terrain.sampleHeight(pt.x, pt.z) + 20, pt.z, 340);
    }
  });
  window.addEventListener('twin:camera-preset', (e) => {
    const mode = e?.detail?.preset;
    exitFollow();
    if (mode === 'overview') {
      flyToPanorama();
    } else if (mode === 'hub') {
      const hub = projected.find((x) => x.id === 'P04') || projected[0];
      if (hub) flyToPoint(hub.x, terrain.sampleHeight(hub.x, hub.z) + 24, hub.z, 360);
    } else if (mode === 'routes') {
      flyToPoint(0, terrain.sampleHeight(0, 0) + 120, 0, Math.max(spanX, spanZ) * 0.42);
    } else if (mode === 'alert') {
      const latest = fleet?.latest?.drones || [];
      const bad = latest.find((d) => d.status === 'fault' || d.offRoute || d.battery < 25 || d.status === 'enroute');
      if (bad) {
        const pt = terrain.project(bad.lon, bad.lat);
        flyToPoint(pt.x, terrain.sampleHeight(pt.x, pt.z) + (bad.alt || 20), pt.z, 260);
      } else {
        flyToPoint(0, terrain.sampleHeight(0, 0) + 60, 0, 700);
      }
    }
  });

  // 4. 机队：数量来自数据库
  fleet = createFleet(scene, 64);
  const droneRes = await fetch('/api/drones', { cache: 'no-store' });
  const { drones } = await droneRes.json();

  // 6. HUD
  setText('stat-drones', drones.length);
  setText('stat-routes', network.routes.length);
  setText('stat-hubs', daily.length);

  const sub = document.querySelector('.brand p');
  if (sub) sub.textContent = 'PENGCHENGBA · 3.65 km² · T100S';

  // 7. 相机（初始稍远再平滑推进至全区总览视角，配合界面入场动画）
  const initView = getPanoramaView();
  controls.target.copy(initView.target);
  camera.position.set(initView.pos.x + 180, initView.pos.y + 280, initView.pos.z + 120);
  controls.update();

  if (loadingBar) loadingBar.style.width = '100%';
  if (loadingPct) loadingPct.textContent = '100%';
  if (loadingText) loadingText.textContent = '场景就绪，正在进入…';
  document.body.classList.remove('scene-preload');
  document.body.classList.add('scene-entering');
  animateCameraTo(initView.pos, initView.target, 760);
  loading?.classList.add('done');
  setTimeout(() => document.body.classList.remove('scene-entering'), 900);
  setTimeout(() => loading?.remove(), 750);
}

// 鼠标指哪，显示经纬度（标点用）
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const coordEl = document.getElementById('coord');

canvas.addEventListener('mousemove', (e) => {
  if (!terrain) return;
  const rect = canvas.getBoundingClientRect();
  ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrain.mesh, true)[0];
  if (hit && coordEl) {
    const g = terrain.unproject(hit.point.x, hit.point.z);
    coordEl.textContent = `经度 ${g.lon.toFixed(6)}　纬度 ${g.lat.toFixed(6)}`;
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

document.getElementById('panorama-btn')?.addEventListener('click', () => {
  flyToPanorama();
});

window.addEventListener('resize', () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);

});

const clock = new THREE.Clock();
let lastSpeedClickAt = 0;

document.querySelectorAll('#sim-speed-bar button[data-scale]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!window.__adminUser?.isSuper) return;
    const scale = Number(btn.dataset.scale);
    lastSpeedClickAt = Date.now();
    document.querySelectorAll('#sim-speed-bar button[data-scale]').forEach((b) => {
      b.classList.toggle('on', Number(b.dataset.scale) === scale);
    });
    try {
      await fetch('/api/sim/speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scale }),
      });
    } catch {}
  });
});

// 相机飞向某个世界坐标 / 全区全景过渡
let camTween = null;
let lastLabelAt = 0;
let fpsFrames = 0;
let fpsAt = performance.now();

function animateCameraTo(toPos, toTarget, dur = 1100) {
  camTween = {
    fromPos: camera.position.clone(),
    toPos: toPos.clone(),
    fromTarget: controls.target.clone(),
    toTarget: toTarget.clone(),
    start: performance.now(),
    dur,
  };
}

function getPanoramaView() {
  const sx = terrain?.spanX || 4172;
  const sz = terrain?.spanZ || 4144;
  const tx = sx * 0.186;
  const tz = sz * 0.077;
  const ty = (terrain?.sampleHeight(tx, tz) ?? terrain?.sampleHeight(0, 0) ?? 0) + 60;
  const narrowBoost = camera.aspect && camera.aspect < 1.35 ? 1.2 / camera.aspect : 1;
  return {
    target: new THREE.Vector3(tx, ty, tz),
    pos: new THREE.Vector3(sx * 0.59 * narrowBoost, ty + sx * 0.35 * narrowBoost, -sz * 0.021 * narrowBoost),
  };
}

function flyToPanorama(dur = 1250) {
  exitFollow();
  const view = getPanoramaView();
  animateCameraTo(view.pos, view.target, dur);
}

function flyToPoint(x, y, z, dist = 420) {
  const toPos = new THREE.Vector3(x + dist * 0.55, y + dist * 0.62, z + dist * 0.7);
  animateCameraTo(toPos, new THREE.Vector3(x, y, z), 1100);
}

// 选中机体：点画面里的飞机
let selectedId = null;
const selRing = new THREE.Mesh(
  new THREE.RingGeometry(7, 11, 36),
  new THREE.MeshBasicMaterial({ color: 0x25d0ff, transparent: true, opacity: 0.85, side: THREE.DoubleSide })
);
selRing.rotation.x = -Math.PI / 2;
selRing.visible = false;
selRing.renderOrder = 5;
scene.add(selRing);

function pickDrone(clientX, clientY) {
  if (!fleet || !terrain) return null;
  const rect = canvas.getBoundingClientRect();
  ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);

  const hit = raycaster.intersectObject(fleet.mesh, false)[0];
  if (hit && hit.instanceId != null && fleet.ids[hit.instanceId]) {
    return fleet.ids[hit.instanceId];
  }

  // 兜底：找屏幕上离点击点最近的机（模型很小的时候点不准）
  const latest = fleet.latest;
  if (!latest) return null;
  let best = null;
  let bestD = 60;
  for (const d of latest.drones) {
    const p = terrain.project(d.lon, d.lat);
    const gy = terrain.sampleHeight(p.x, p.z) + (d.alt || 0);
    const v = new THREE.Vector3(p.x, gy, p.z).project(camera);
    if (v.z >= 1) continue;
    const sx = (v.x * 0.5 + 0.5) * rect.width;
    const sy = (-v.y * 0.5 + 0.5) * rect.height;
    const dist = Math.hypot(sx - (clientX - rect.left), sy - (clientY - rect.top));
    if (dist < bestD) {
      bestD = dist;
      best = d.id;
    }
  }
  return best;
}

let ptrDownX = 0;
let ptrDownY = 0;
canvas.addEventListener('pointerdown', (e) => {
  ptrDownX = e.clientX;
  ptrDownY = e.clientY;
});

canvas.addEventListener('click', (e) => {
  if (placingNfz) return; // 放置模式时不选机
  if (Math.hypot(e.clientX - ptrDownX, e.clientY - ptrDownY) > 6) return; // 拖拽旋转视野不触发点选
  const id = pickDrone(e.clientX, e.clientY);
  if (!id && followId) exitFollow();
  window.dispatchEvent(new CustomEvent('twin:select', { detail: { id, fromScene: true } }));
});

// 从运力池点选：选中 + 镜头飞过去
window.addEventListener('twin:select', (e) => {
  const id = e?.detail?.id ?? null;
  selectedId = id;
  selRing.visible = !!id;
  if (id && e?.detail?.fly) {
    const snap = fleet?.latest;
    const d = snap?.drones?.find((x) => x.id === id);
    if (d) {
      const p = terrain.project(d.lon, d.lat);
      flyToPoint(p.x, terrain.sampleHeight(p.x, p.z) + (d.alt || 0), p.z, 320);
    }
  }
});

// ---------------- 建筑点选：点哪栋，哪栋立起来 ----------------
let placingHouse = false;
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
    if (placingNfz) undoNfzPoint();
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

// 沉浸模式（隐藏所有面板，只留 3D）
const focusBtn = document.getElementById('focus-btn');
function toggleFocus() {
  document.body.classList.toggle('focus');
}
focusBtn?.addEventListener('click', toggleFocus);

// 禁飞区 3D 空域渲染、手绘任意多边形标注与自动绕飞路径渲染
const nfzGroup = new THREE.Group();
const nfzDraftGroup = new THREE.Group();
const detourLinesGroup = new THREE.Group();
scene.add(nfzGroup);
scene.add(nfzDraftGroup);
scene.add(detourLinesGroup);
let lastNfzSig = '';
let lastDetourSig = '';
let placingNfz = false;
let nfzDraftPoints = [];
let nfzHoverPoint = null;
let nfzPointerDown = null;

function disposeGroupChildren(group) {
  while (group.children.length) {
    const ch = group.children.pop();
    ch.geometry?.dispose?.();
    ch.material?.dispose?.();
  }
}

function buildPolygonZoneMeshes(group, rawPts, { fillColor = 0xff3b52, lineColor = 0xff4d5e, wallOpacity = 0.22, fillOpacity = 0.16, closed = true } = {}) {
  if (!terrain || rawPts.length < 1) return;
  const pts = rawPts.map((pt) => {
    const p = pt.x != null ? pt : terrain.project(Number(pt.lon), Number(pt.lat));
    const gy = terrain.sampleHeight(p.x, p.z);
    return { x: p.x, z: p.z, gy };
  });

  const minY = Math.min(...pts.map((p) => p.gy)) - 12;
  const maxY = Math.max(...pts.map((p) => p.gy));
  const groundY = maxY + 6;
  const topY = maxY + 190;

  if (closed && pts.length >= 3) {
    // 1. 垂直围栏墙体
    const wallVerts = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      wallVerts.push(
        a.x, minY, a.z, b.x, minY, b.z, b.x, topY, b.z,
        a.x, minY, a.z, b.x, topY, b.z, a.x, topY, a.z
      );
    }
    const wallGeo = new THREE.BufferGeometry();
    wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallVerts, 3));
    const wallMat = new THREE.MeshBasicMaterial({
      color: fillColor,
      transparent: true,
      opacity: wallOpacity,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    group.add(new THREE.Mesh(wallGeo, wallMat));

    // 2. 顶部与贴地水平面填充
    const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
    const faces = THREE.ShapeUtils.triangulateShape(contour, []);
    if (faces.length) {
      const fillVerts = [];
      for (const [i0, i1, i2] of faces) {
        const p0 = pts[i0], p1 = pts[i1], p2 = pts[i2];
        fillVerts.push(p0.x, groundY, p0.z, p1.x, groundY, p1.z, p2.x, groundY, p2.z);
      }
      const fillGeo = new THREE.BufferGeometry();
      fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(fillVerts, 3));
      const fillMat = new THREE.MeshBasicMaterial({
        color: fillColor,
        transparent: true,
        opacity: fillOpacity,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      group.add(new THREE.Mesh(fillGeo, fillMat));
    }

    // 3. 底部与顶部边界框线
    for (const yLevel of [groundY + 0.5, topY]) {
      const lineGeo = new THREE.BufferGeometry().setFromPoints(
        pts.map((p) => new THREE.Vector3(p.x, yLevel, p.z))
      );
      const lineMat = new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: yLevel === topY ? 0.55 : 0.92 });
      group.add(new THREE.LineLoop(lineGeo, lineMat));
    }
  } else if (pts.length >= 2) {
    const lineGeo = new THREE.BufferGeometry().setFromPoints(
      pts.map((p) => new THREE.Vector3(p.x, p.gy + 8, p.z))
    );
    group.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: 0.9 })));
  }
}

function updateNoFlyZones(zones) {
  if (!terrain) return;
  const sig = JSON.stringify(zones || []);
  if (sig === lastNfzSig) return;
  lastNfzSig = sig;
  disposeGroupChildren(nfzGroup);
  for (const z of zones || []) {
    if (!z.active) continue;
    if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
      buildPolygonZoneMeshes(nfzGroup, z.polygon, {
        fillColor: 0xff3b52,
        lineColor: 0xff4d5e,
        wallOpacity: 0.24,
        fillOpacity: 0.18,
        closed: true,
      });
      continue;
    }
    const p = terrain.project(Number(z.lon), Number(z.lat));
    const gy = terrain.sampleHeight(p.x, p.z);
    const cylGeo = new THREE.CylinderGeometry(z.radiusM, z.radiusM, 190, 32, 1, true);
    const cylMat = new THREE.MeshBasicMaterial({
      color: 0xff3b52,
      transparent: true,
      opacity: 0.22,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const dome = new THREE.Mesh(cylGeo, cylMat);
    dome.position.set(p.x, gy + 95, p.z);
    nfzGroup.add(dome);

    const ringGeo = new THREE.RingGeometry(Math.max(4, z.radiusM - 4), z.radiusM, 40);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(p.x, gy + 6, p.z);
    nfzGroup.add(ring);
  }
}

const nfzDrawBar = document.getElementById('nfz-draw-bar');
const nfzDrawStatus = document.getElementById('nfz-draw-status');
const nfzDrawName = document.getElementById('nfz-draw-name');
const nfzDrawDone = document.getElementById('nfz-draw-done');
const nfzDrawUndo = document.getElementById('nfz-draw-undo');
const nfzDrawCancel = document.getElementById('nfz-draw-cancel');

function syncNfzDrawBar() {
  if (!nfzDrawBar) return;
  nfzDrawBar.classList.toggle('on', placingNfz);
  const cnt = nfzDraftPoints.length;
  if (nfzDrawStatus) {
    nfzDrawStatus.textContent = cnt < 3
      ? `手绘禁飞区：已标 ${cnt} 个顶点（左键点击地图加点，至少 3 个点）`
      : `手绘禁飞区：已标 ${cnt} 个顶点（双击地图或点「完成闭合」生成）`;
  }
  if (nfzDrawDone) nfzDrawDone.disabled = cnt < 3;
  if (nfzDrawUndo) nfzDrawUndo.disabled = cnt === 0;
}

function renderNfzDraft() {
  disposeGroupChildren(nfzDraftGroup);
  if (!placingNfz || !terrain) return;
  for (let i = 0; i < nfzDraftPoints.length; i++) {
    const pt = nfzDraftPoints[i];
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(7, 12, 12),
      new THREE.MeshBasicMaterial({ color: i === 0 ? 0x2be08a : 0x28d7ff })
    );
    dot.position.set(pt.x, pt.gy + 10, pt.z);
    nfzDraftGroup.add(dot);
  }
  const previewPts = nfzHoverPoint ? [...nfzDraftPoints, nfzHoverPoint] : [...nfzDraftPoints];
  if (previewPts.length >= 2) {
    buildPolygonZoneMeshes(nfzDraftGroup, previewPts, {
      fillColor: 0x28d7ff,
      lineColor: 0x6bf2c6,
      wallOpacity: 0.14,
      fillOpacity: 0.14,
      closed: previewPts.length >= 3,
    });
  }
}

let nfzReturnRole = null;

function stopNfzDrawing() {
  placingNfz = false;
  nfzDraftPoints = [];
  nfzHoverPoint = null;
  nfzPointerDown = null;
  canvas.style.cursor = '';
  disposeGroupChildren(nfzDraftGroup);
  syncNfzDrawBar();
  const coordEl = document.getElementById('coord');
  if (coordEl && coordEl.textContent.includes('手绘禁飞区')) coordEl.classList.remove('on');
  document.body.classList.remove('nfz-drawing-overlay');
  if (nfzReturnRole === 'D') {
    nfzReturnRole = null;
    window.dispatchEvent(new CustomEvent('twin:nfz-done'));
  }
}

function updateDetourRoutes(drones = []) {
  if (!terrain) return;
  const detours = drones.filter(
    (d) => (d.status === 'enroute' || d.status === 'returning')
      && Array.isArray(d.routeWaypoints)
      && d.routeWaypoints.length > 2
  );
  const sig = detours.map((d) => `${d.id}:${d.routeWaypoints.map((p) => p.join(',')).join(';')}`).join('|');
  if (sig === lastDetourSig) return;
  lastDetourSig = sig;
  disposeGroupChildren(detourLinesGroup);
  for (const d of detours) {
    const pts = [];
    const baseAlt = Math.max(36, Number(d.alt || 48));
    for (let i = 0; i < d.routeWaypoints.length; i++) {
      const [lon, lat] = d.routeWaypoints[i];
      const p = terrain.project(lon, lat);
      const gy = terrain.sampleHeight(p.x, p.z);
      const arch = i > 0 && i < d.routeWaypoints.length - 1 ? 16 : 6;
      pts.push(new THREE.Vector3(p.x, gy + Math.max(baseAlt, 42) + arch, p.z));
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(
      geo,
      new THREE.LineBasicMaterial({ color: 0x28d7ff, transparent: true, opacity: 0.92 })
    );
    line.renderOrder = 6;
    detourLinesGroup.add(line);
    for (let i = 1; i < pts.length - 1; i++) {
      const wpDot = new THREE.Mesh(
        new THREE.SphereGeometry(4.5, 10, 10),
        new THREE.MeshBasicMaterial({ color: 0xffd176 })
      );
      wpDot.position.copy(pts[i]);
      detourLinesGroup.add(wpDot);
    }
  }
}

function undoNfzPoint() {
  if (!nfzDraftPoints.length) return;
  nfzDraftPoints.pop();
  syncNfzDrawBar();
  renderNfzDraft();
}

async function finishNfzDrawing() {
  if (nfzDraftPoints.length < 3) return;
  const polygon = nfzDraftPoints.map((p) => ({ lon: p.lon, lat: p.lat }));
  const name = (nfzDrawName?.value || '').trim();
  const prevReturn = nfzReturnRole;
  if (nfzDrawName) nfzDrawName.value = '';
  try {
    const r = await fetch('/api/zones/add', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, polygon }),
    });
    const data = await r.json();
    const banner = document.getElementById('role-switch-banner');
    if (banner && data?.zone) {
      banner.textContent = prevReturn === 'D'
        ? `✓ 已生成自定义禁飞区「${data.zone.name}」(${data.zone.id})`
        : `✓ 已生成自定义禁飞区「${data.zone.name}」(${data.zone.id}) · 切至 D 岗可管理`;
      banner.classList.add('show');
      setTimeout(() => banner.classList.remove('show'), 2200);
    }
  } catch {}
  stopNfzDrawing();
}

function pickTerrainPoint(e) {
  if (!terrain) return null;
  const rect = canvas.getBoundingClientRect();
  ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrain.mesh, true)[0];
  if (!hit) return null;
  const g = terrain.unproject(hit.point.x, hit.point.z);
  const gy = terrain.sampleHeight(hit.point.x, hit.point.z);
  return { lon: g.lon, lat: g.lat, x: hit.point.x, z: hit.point.z, gy };
}

window.addEventListener('twin:nfz-place', (e) => {
  const next = e?.detail?.on != null ? !!e.detail.on : !placingNfz;
  if (!next) {
    stopNfzDrawing();
    return;
  }
  placingHouse = false;
  placingNfz = true;
  nfzReturnRole = e?.detail?.returnRole || null;
  document.body.classList.toggle('nfz-drawing-overlay', nfzReturnRole === 'D');
  nfzDraftPoints = [];
  nfzHoverPoint = null;
  canvas.style.cursor = 'crosshair';
  if (nfzDrawName) nfzDrawName.value = '';
  syncNfzDrawBar();
  renderNfzDraft();
});

nfzDrawDone?.addEventListener('click', finishNfzDrawing);
nfzDrawUndo?.addEventListener('click', undoNfzPoint);
nfzDrawCancel?.addEventListener('click', stopNfzDrawing);

canvas.addEventListener('pointerdown', (e) => {
  if (!placingNfz) return;
  nfzPointerDown = { x: e.clientX, y: e.clientY };
});

canvas.addEventListener('pointermove', (e) => {
  if (!placingNfz || !terrain || !nfzDraftPoints.length) return;
  const pt = pickTerrainPoint(e);
  if (pt) {
    nfzHoverPoint = pt;
    renderNfzDraft();
  }
});

canvas.addEventListener('contextmenu', (e) => {
  if (!placingNfz) return;
  e.preventDefault();
  undoNfzPoint();
});

canvas.addEventListener('click', (e) => {
  if (!placingNfz || !terrain) return;
  if (nfzPointerDown && Math.hypot(e.clientX - nfzPointerDown.x, e.clientY - nfzPointerDown.y) > 6) {
    return;
  }
  const pt = pickTerrainPoint(e);
  if (!pt) return;
  const prev = nfzDraftPoints[nfzDraftPoints.length - 1];
  if (prev && Math.hypot(pt.x - prev.x, pt.z - prev.z) < 4) return;
  nfzDraftPoints.push(pt);
  syncNfzDrawBar();
  renderNfzDraft();
});

canvas.addEventListener('dblclick', (e) => {
  if (!placingNfz) return;
  e.preventDefault();
  if (nfzDraftPoints.length >= 3) finishNfzDrawing();
});

// 跟随视角
let followId = null;
let followMode = 'chase'; // chase | fpv
let chaseHeading = null;
const _chaseTarget = new THREE.Vector3();
const _chaseBack = new THREE.Vector3();
const cockpit = document.getElementById('cockpit');
const fpvReticle = document.getElementById('fpv-reticle');

function exitFollow(notify = true) {
  const wasFollowing = !!followId;
  followId = null;
  chaseHeading = null;
  controls.minDistance = 80;
  controls.maxPolarAngle = Math.PI * 0.4;
  cockpit?.classList.remove('on');
  fpvReticle?.classList.remove('on');
  if (notify && wasFollowing) {
    window.dispatchEvent(new CustomEvent('twin:follow-changed', { detail: { id: null, mode: null } }));
  }
}

controls.addEventListener('start', () => {
  camTween = null;
  if (followId && followMode === 'chase') {
    exitFollow();
  }
});

window.addEventListener('twin:follow', (e) => {
  const id = e?.detail?.id || null;
  const mode = e?.detail?.mode || 'chase';
  if (!id) {
    exitFollow(false);
    return;
  }
  followId = id;
  followMode = mode;
  camTween = null;
  chaseHeading = null;
  controls.autoRotate = false;
  controls.minDistance = mode === 'fpv' ? 5 : 22;
  controls.maxPolarAngle = mode === 'fpv' ? Math.PI * 0.85 : Math.PI * 0.48;
  const onFpv = mode === 'fpv';
  cockpit?.classList.toggle('on', onFpv);
  fpvReticle?.classList.toggle('on', onFpv);
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'KeyF' || e.code === 'Escape') {
    exitFollow();
    stopNfzDrawing();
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

renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.05);
  if (network) network.update(clock.elapsedTime);

  if (fleet && terrain) {
    const renderTs = Date.now() + clockOffset - 150;
    const placed = fleet.update(renderTs, terrain.project, terrain.sampleHeight, camera.position);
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

    // 选中环
    if (selectedId) {
      const t = placed.find((p) => p.id === selectedId);
      if (t) {
        selRing.position.set(t.x, terrain.sampleHeight(t.x, t.z) + 2, t.z);
        selRing.visible = true;
      } else {
        selRing.visible = false;
      }
    } else {
      selRing.visible = false;
    }

    if (followId) {
      const t = placed.find((x) => x.id === followId);
      if (t) {
        if (followMode === 'fpv') {
          const h = THREE.MathUtils.degToRad(t.heading || 0);
          const fx = Math.sin(h);
          const fz = -Math.cos(h);
          const eye = new THREE.Vector3(t.pos.x + fx * 6, t.pos.y + 7, t.pos.z + fz * 6);
          const look = new THREE.Vector3(t.pos.x + fx * 320, t.pos.y - 26, t.pos.z + fz * 320);
          camera.position.lerp(eye, 0.35);
          controls.target.lerp(look, 0.35);
          if (cockpit) {
            const spdMps = Number(t.speedMps ?? 0);
            cockpit.querySelector('.cp-alt').textContent = Math.round(t.pos.y - terrain.sampleHeight(t.x, t.z)) + ' m';
            cockpit.querySelector('.cp-hdg').textContent = String(Math.round(t.heading || 0)).padStart(3, '0') + '°';
            cockpit.querySelector('.cp-spd').textContent = `${(spdMps * 3.6).toFixed(1)} km/h (${spdMps.toFixed(1)} m/s)`;
            cockpit.querySelector('.cp-bat').textContent = Number(t.battery).toFixed(1) + '%';
            const zName = latestZoneByDrone.get(t.id);
            cockpit.querySelector('.cp-id').textContent = t.id + (t.offRoute ? ` ⚠禁飞区(${zName || '越界'})` : '');
            const distEl = cockpit.querySelector('.cp-dist');
            if (distEl) distEl.textContent = `${t.stationDistM || 0} / ${t.cumDistM || 0} m`;
          }
        } else {
          const airborne = t.status !== 'idle' && t.status !== 'charging' && t.status !== 'fault' && t.status !== 'landed';
          const rawH = Number.isFinite(t.heading) ? t.heading : 0;
          if (chaseHeading === null) chaseHeading = rawH;
          const dAng = ((rawH - chaseHeading + 540) % 360) - 180;
          chaseHeading = ((chaseHeading + dAng * Math.min(1, 1 - Math.exp(-4.5 * dt))) % 360 + 360) % 360;

          const rad = THREE.MathUtils.degToRad(chaseHeading + (airborne ? 0 : 32));
          const bx = -Math.sin(rad);
          const bz = Math.cos(rad);
          const backDist = airborne ? 64 : 42;
          const backUp = airborne ? 21 : 17;
          const camX = t.pos.x + bx * backDist;
          const camZ = t.pos.z + bz * backDist;
          const groundUnderCam = terrain ? terrain.sampleHeight(camX, camZ) : 0;
          const camY = Math.max(t.pos.y + backUp, groundUnderCam + 6);

          _chaseTarget.set(t.pos.x, t.pos.y + (airborne ? 2.5 : 1.5), t.pos.z);
          _chaseBack.set(camX, camY, camZ);
          controls.target.lerp(_chaseTarget, 1 - Math.exp(-9.0 * dt));
          camera.position.lerp(_chaseBack, 1 - Math.exp(-4.8 * dt));
        }
      }
    }
  }

  if (camTween) {
    const k = Math.min(1, (performance.now() - camTween.start) / camTween.dur);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    camera.position.lerpVectors(camTween.fromPos, camTween.toPos, e);
    controls.target.lerpVectors(camTween.fromTarget, camTween.toTarget, e);
    if (k >= 1) camTween = null;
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
  camera.updateMatrixWorld();
  if (labels) {
    labels.update(camera, window.innerWidth, window.innerHeight);
  }
  renderer.render(scene, camera);
  if (typeof window.__d3dMirrorCb === 'function') {
    window.__d3dMirrorCb(renderer.domElement);
  }
});

(async function bootstrap() {
  const currentUser = await ensureAdminAuthenticated();
  window.__adminUser = currentUser;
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


































