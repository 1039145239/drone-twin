// 小程序实时无人机地图追踪（卫星瓦片绘制、平滑缩放平移与 SSE 位置流）
import { state, $, $$, api, hooks } from './state.js';

const TRACK_Z = 17;
const TILE_MIN_X = 104124, TILE_MAX_X = 104139;
const TILE_MIN_Y = 53444, TILE_MAX_Y = 53459;
const tileCache = new Map();
let trackTimer = null;
let trackRaf = null;
let pulsePhase = 0;

function lon2tileX(lon, z) {
  return ((lon + 180) / 360) * Math.pow(2, z);
}
function lat2tileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z);
}
function havM(lon1, lat1, lon2, lat2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function getSatTile(tx, ty) {
  if (tx < TILE_MIN_X || tx > TILE_MAX_X || ty < TILE_MIN_Y || ty > TILE_MAX_Y) return null;
  const key = `${tx}_${ty}`;
  let rec = tileCache.get(key);
  if (!rec) {
    const img = new Image();
    rec = { img, ok: false };
    img.onload = () => { rec.ok = true; drawTrackMap(); };
    img.src = `/tiles2/imagery/${TRACK_Z}/${tx}/${ty}.jpg`;
    tileCache.set(key, rec);
  }
  return rec.ok ? rec.img : null;
}

async function fetchTrackSnapshot() {
  if (!state.trackOrderId) return;
  try {
    const data = await api(`/api/miniapp/order/track?id=${encodeURIComponent(state.trackOrderId)}`);
    state.trackData = data;
    updateTrackSheet();
    drawTrackMap();
  } catch (e) {
    console.warn('track fetch error', e);
  }
}

const arrivedAnims = new Map(); // orderId:droneId -> { droneId, startLon, startLat, heading, startedAt, durMs }
const seenEnrouteSorties = new Map(); // sortieOrderId -> { droneId, lon, lat, heading }
const trackCamView = { cx: null, cy: null, px: null, fitPx: 200, spanX: 0, spanY: 0, lastAt: 0, zoomMul: 1 };
let lastRenderedDrones = [];

function resetTrackCamView() {
  trackCamView.cx = null;
  trackCamView.cy = null;
  trackCamView.px = null;
  trackCamView.fitPx = 200;
  trackCamView.spanX = 0;
  trackCamView.spanY = 0;
  trackCamView.lastAt = 0;
  trackCamView.zoomMul = 1;
}

function syncTrackControlsUI() {
  const drones = collectTrackDrones(state.trackData);
  const recBtn = $('#trackRecenterBtn');
  const nextBtn = $('#trackNextDroneBtn');
  if (state.trackMode === 'follow') {
    const cur = drones.find((d) => d.id === state.trackFollowDroneId) || drones[0];
    recBtn.textContent = cur ? `🛸 跟随 ${cur.id} · 点此全览` : '🗺️ 查看全航线';
    recBtn.classList.add('active');
  } else if (state.trackMode === 'pan') {
    recBtn.textContent = '🎯 回到全览';
    recBtn.classList.remove('active');
  } else {
    recBtn.textContent = '🛸 跟随机体';
    recBtn.classList.remove('active');
  }
  if (nextBtn) {
    if (drones.length > 1) {
      nextBtn.style.display = 'inline-block';
      const idx = drones.findIndex((d) => d.id === state.trackFollowDroneId);
      const nextD = drones[(idx >= 0 ? idx + 1 : 0) % drones.length];
      nextBtn.textContent = `⇄ 看 ${nextD.id}`;
    } else {
      nextBtn.style.display = 'none';
    }
  }
}

export function openTrackView(orderId) {
  state.trackOrderId = orderId;
  state.trackMode = 'overview';
  state.trackFollowDroneId = null;
  arrivedAnims.clear();
  seenEnrouteSorties.clear();
  lastRenderedDrones = [];
  resetTrackCamView();
  syncTrackControlsUI();
  $('#trackView').classList.add('open');
  fetchTrackSnapshot();
  clearInterval(trackTimer);
  trackTimer = setInterval(fetchTrackSnapshot, 1200);
  if (!trackRaf) trackLoop();
}

export function closeTrackView() {
  state.trackOrderId = null;
  state.trackFollowDroneId = null;
  arrivedAnims.clear();
  seenEnrouteSorties.clear();
  lastRenderedDrones = [];
  resetTrackCamView();
  $('#trackView').classList.remove('open');
  clearInterval(trackTimer);
  trackTimer = null;
  if (trackRaf) {
    cancelAnimationFrame(trackRaf);
    trackRaf = null;
  }
}

function zoomTrackMap(factor) {
  trackCamView.zoomMul = Math.max(0.32, Math.min(3.2, (trackCamView.zoomMul || 1) * factor));
  drawTrackMap();
}

export function bindTrackEvents() {
  $('#closeTrackBtn').addEventListener('click', closeTrackView);
  $('#trackRecenterBtn').addEventListener('click', () => {
    const drones = collectTrackDrones(state.trackData);
    if (state.trackMode === 'follow' || state.trackMode === 'pan') {
      state.trackMode = 'overview';
      state.trackFollowDroneId = null;
      trackCamView.zoomMul = 1;
    } else {
      state.trackMode = 'follow';
      if (drones.length && !drones.some((d) => d.id === state.trackFollowDroneId)) {
        state.trackFollowDroneId = drones[0].id;
      }
    }
    syncTrackControlsUI();
    updateTrackSheet();
    drawTrackMap();
  });

  $('#trackNextDroneBtn').addEventListener('click', () => {
    const drones = collectTrackDrones(state.trackData);
    if (!drones.length) return;
    const curIdx = drones.findIndex((d) => d.id === state.trackFollowDroneId);
    const nextIdx = curIdx >= 0 ? (curIdx + 1) % drones.length : 0;
    state.trackMode = 'follow';
    state.trackFollowDroneId = drones[nextIdx].id;
    syncTrackControlsUI();
    updateTrackSheet();
    drawTrackMap();
  });

  $('#trackZoomIn').addEventListener('click', () => zoomTrackMap(1.28));
  $('#trackZoomOut').addEventListener('click', () => zoomTrackMap(1 / 1.28));

  // 支持鼠标滚轮缩放、单指/左键拖拽平移、双指捏合缩放、点击地图上的某架飞机直接跟随
  (() => {
    const cvs = $('#trackCanvas');
    if (!cvs) return;
    const ptrs = new Map();
    let dragStart = null;
    let lastPinchDist = null;
    let movedTotal = 0;

    cvs.addEventListener('wheel', (e) => {
      if (!state.trackOrderId) return;
      e.preventDefault();
      zoomTrackMap(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    }, { passive: false });

    cvs.addEventListener('pointerdown', (e) => {
      if (!state.trackOrderId) return;
      cvs.setPointerCapture?.(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 1) {
        dragStart = { x: e.clientX, y: e.clientY };
        movedTotal = 0;
        lastPinchDist = null;
      } else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        lastPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        dragStart = null;
      }
    });

    cvs.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId)) return;
      const prev = ptrs.get(e.pointerId);
      const cur = { x: e.clientX, y: e.clientY };
      ptrs.set(e.pointerId, cur);

      if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (lastPinchDist && d > 10) {
          zoomTrackMap(d / lastPinchDist);
        }
        lastPinchDist = d;
        movedTotal = 999;
        return;
      }

      if (dragStart && trackCamView.px) {
        const dx = cur.x - prev.x;
        const dy = cur.y - prev.y;
        movedTotal += Math.hypot(dx, dy);
        if (movedTotal > 4) {
          if (state.trackMode !== 'pan') {
            state.trackMode = 'pan';
            syncTrackControlsUI();
          }
          trackCamView.cx -= dx / trackCamView.px;
          trackCamView.cy -= dy / trackCamView.px;
          drawTrackMap();
        }
      }
    });

    const endPtr = (e) => {
      const wasSingleTap = ptrs.size === 1 && movedTotal <= 6;
      ptrs.delete(e.pointerId);
      if (ptrs.size < 2) lastPinchDist = null;
      if (ptrs.size === 0) dragStart = null;
      if (wasSingleTap && lastRenderedDrones.length) {
        const rect = cvs.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const hit = lastRenderedDrones.find((item) => Math.hypot(item.px - mx, item.py - my) <= 24);
        if (hit) {
          state.trackMode = 'follow';
          state.trackFollowDroneId = hit.id;
          syncTrackControlsUI();
          updateTrackSheet();
          drawTrackMap();
        }
      }
    };
    cvs.addEventListener('pointerup', endPtr);
    cvs.addEventListener('pointercancel', endPtr);
  })();
}

export function closeStreamEs() {
  try { streamEs?.close(); } catch {}
  streamEs = null;
}

hooks.closeStreamEs = closeStreamEs;
hooks.startLiveStream = startLiveStream;

function trackLoop() {
  if (!state.trackOrderId) { trackRaf = null; return; }
  pulsePhase = (pulsePhase + 0.06) % (Math.PI * 2);
  drawTrackMap();
  trackRaf = requestAnimationFrame(trackLoop);
}

export function isDroneStillEnroute(dr) {
  return !!dr && !['hovering', 'returning', 'landing', 'idle', 'charging'].includes(dr.status);
}

export function undeliveredSortieSet(o) {
  const s = new Set();
  if (!o) return s;
  if (Array.isArray(o.sorties) && o.sorties.length) {
    for (const x of o.sorties) {
      if (x.status !== 'delivered' && x.status !== 'cancelled') s.add(x.orderId);
    }
  } else if (o.status !== 'delivered' && o.status !== 'cancelled') {
    s.add(o.id);
  }
  return s;
}

function syncArrivalAnims(d) {
  const o = d?.order;
  if (!o) return;
  const sorties = Array.isArray(o.sorties) && o.sorties.length
    ? o.sorties
    : [{ orderId: o.id, status: o.status, droneId: d?.drone?.id || null }];
  const now = performance.now();

  for (const s of sorties) {
    const live = Object.values(state.liveDrones).find((dr) => dr && dr.orderId === s.orderId)
      || (s.droneId ? state.liveDrones[s.droneId] : null);
    const matchLive = live && live.orderId === s.orderId ? live : null;

    if (s.status !== 'delivered' && s.status !== 'cancelled' && isDroneStillEnroute(matchLive)) {
      seenEnrouteSorties.set(s.orderId, {
        droneId: matchLive.id,
        lon: matchLive.lon,
        lat: matchLive.lat,
        heading: matchLive.heading || 0,
      });
      continue;
    }

    const arrivedNow = s.status === 'delivered' || (matchLive && matchLive.status === 'hovering');
    if (arrivedNow) {
      const prev = seenEnrouteSorties.get(s.orderId);
      const did = prev?.droneId || matchLive?.id || s.droneId;
      const key = `${s.orderId}:${did || 'u'}`;
      if (did && !arrivedAnims.has(key) && (prev || (matchLive && matchLive.status === 'hovering'))) {
        arrivedAnims.set(key, {
          droneId: did,
          startLon: prev?.lon ?? matchLive?.lon ?? o.to?.lon,
          startLat: prev?.lat ?? matchLive?.lat ?? o.to?.lat,
          heading: prev?.heading ?? matchLive?.heading ?? 0,
          startedAt: now,
          durMs: 2400,
        });
      }
      seenEnrouteSorties.delete(s.orderId);
    }
  }
}

function collectTrackDrones(d) {
  const o = d?.order;
  if (!o) return [];
  syncArrivalAnims(d);
  if (o.status === 'delivered' || o.status === 'cancelled') return [];
  const pendingIds = undeliveredSortieSet(o);
  if (!pendingIds.size) return [];
  const byId = new Map();
  const baseList = Array.isArray(d.drones) && d.drones.length ? d.drones : (d.drone ? [d.drone] : []);
  for (const dr of baseList) {
    if (!dr?.id) continue;
    const liveSse = state.liveDrones[dr.id];
    if (liveSse && !pendingIds.has(liveSse.orderId)) continue; // 已改派或该架次已送达返航
    const merged = liveSse || dr;
    if (isDroneStillEnroute(merged) && pendingIds.has(merged.orderId)) {
      byId.set(dr.id, merged);
    }
  }
  for (const dr of Object.values(state.liveDrones)) {
    if (isDroneStillEnroute(dr) && pendingIds.has(dr.orderId)) byId.set(dr.id, dr);
  }
  return [...byId.values()];
}

function droneLegInfo(dr, fromPt, toPt) {
  const isPickup = !!dr && (
    dr.legTarget === 'pickup' ||
    dr.stage === 'to_pickup' ||
    ((dr.status === 'loading' || dr.status === 'takeoff' || dr.status === 'awaiting_b') &&
      dr.stage !== 'to_dest' &&
      dr.toId &&
      fromPt?.id &&
      dr.toId === fromPt.id &&
      fromPt.id !== toPt?.id)
  );
  const pt = isPickup ? fromPt : toPt;
  const dist = isPickup
    ? (dr.distToPickupM ?? dr.legDistM ?? (pt ? Math.round(havM(dr.lon, dr.lat, pt.lon, pt.lat)) : 0))
    : (dr.legDistM ?? dr.distToDestM ?? (pt ? Math.round(havM(dr.lon, dr.lat, pt.lon, pt.lat)) : 0));
  const spd = Math.max(dr?.speedMps || 12, 8);
  const eta = dr?.legEtaSec ?? (isPickup ? Math.max(1, Math.round(dist / spd)) : (dr?.etaSec ?? Math.max(1, Math.round(dist / spd))));
  return {
    isPickup,
    targetPt: pt,
    dist,
    eta,
    label: isPickup ? '距取货点' : '距终点',
  };
}

function updateTrackSheet() {
  const d = state.trackData;
  if (!d || !d.order) return;
  const o = d.order;
  const drones = collectTrackDrones(d);
  const pendingIds = undeliveredSortieSet(o);
  const liveList = drones.filter((x) => !x.idleFallback || pendingIds.has(x.orderId));
  const live = liveList[0] || null;
  const toPt = o.to;
  const fromPt = o.from;

  const activeOnOrder = liveList.filter((x) => pendingIds.has(x.orderId));
  const focusedDrone = (state.trackFollowDroneId && liveList.find((x) => x.id === state.trackFollowDroneId)) || live;
  syncTrackControlsUI();
  const allPickup = activeOnOrder.length
    ? activeOnOrder.every((x) => droneLegInfo(x, fromPt, toPt).isPickup)
    : (d.tracking?.legTarget === 'pickup');
  let distM = d.tracking?.distToDestM;
  let etaSec = d.tracking?.etaSec;
  if (activeOnOrder.length) {
    const infos = activeOnOrder.map((x) => droneLegInfo(x, fromPt, toPt));
    const focusInfos = allPickup ? infos : infos.filter((i) => !i.isPickup);
    const pickFrom = focusInfos.length ? focusInfos : infos;
    distM = Math.max(...pickFrom.map((i) => i.dist ?? 0));
    const etas = pickFrom.map((i) => i.eta).filter((v) => v != null && v > 0);
    if (etas.length) etaSec = Math.max(...etas);
  } else if (o.status !== 'delivered' && live && toPt) {
    const info = droneLegInfo(live, fromPt, toPt);
    distM = info.dist;
    etaSec = info.eta;
  }

  const totalM = Math.max(50, d.tracking?.totalDistM || (fromPt && toPt ? Math.round(havM(fromPt.lon, fromPt.lat, toPt.lon, toPt.lat)) : 800));
  let pct = d.tracking?.progressPct ?? 8;
  if (o.status === 'delivered') {
    distM = 0; etaSec = 0; pct = 100;
  } else if ((o.splitCount || 1) > 1 && o.sorties?.length) {
    const sumPct = o.sorties.reduce((sum, s) => {
      if (s.status === 'delivered') return sum + 100;
      const dr = liveList.find((x) => x.orderId === s.orderId);
      const sd = dr?.distToDestM ?? s.distToDestM ?? totalM;
      return sum + (s.status === 'pending' ? 0 : Math.min(96, Math.max(18, Math.round((1 - sd / totalM) * 78 + 18))));
    }, 0);
    pct = Math.round(sumPct / o.sorties.length);
  } else if (live && distM != null) {
    pct = live.stage === 'to_pickup' ? 24 : live.stage === 'loading' ? 35 : Math.min(96, Math.max(38, Math.round((1 - distM / totalM) * 60 + 38)));
  }

  const stageMap = {
    pending: '正在通知附近飞手与机巢调度',
    assigned: '已派单，无人机准备垂直起飞',
    takeoff: allPickup ? '无人机已起飞，正飞往取货点' : '无人机正在垂直起飞攀升',
    to_pickup: `正在前往「${fromPt?.name || '起飞点'}」取货`,
    loading: `已抵达「${fromPt?.name || '装货点'}」装货中`,
    to_dest: `已取货，正全速飞往「${toPt?.name || '目的地'}」`,
    delivering: `已抵达「${toPt?.name || '目的地'}」现场作业卸货`,
    delivered: '任务已完成，无人机安全返航',
    cancelled: '订单已取消',
  };
  const stageKey = o.status === 'delivered' ? 'delivered' : o.status === 'cancelled' ? 'cancelled' : (live?.stage || live?.status || o.status);
  const postponed = o.status === 'weather_postponed';
  const transfer = o.status === 'land_transfer';
  const stageTitle = postponed ? '气象停飞' : transfer ? '地面接驳中' : (o.splitCount || 1) > 1
    ? (d.tracking?.stageLabel || `${o.splitCount} 架次协同执飞中`)
    : (stageMap[stageKey] || '无人机实时执行任务中');

  const targetPrefix = allPickup ? '距取货点' : '距终点';
  const distText = distM == null ? '--' : distM >= 1000 ? (distM / 1000).toFixed(2) : String(Math.round(distM));
  const distUnit = distM != null && distM >= 1000 ? `${targetPrefix} (公里)` : `${targetPrefix} (米)`;
  const distShort = distM == null ? '待起飞' : distM >= 1000 ? `${(distM / 1000).toFixed(2)} km` : `${Math.round(distM)} m`;

  const estFlightSec = distM > 0 ? Math.max(8, Math.ceil(distM / 30)) : null;
  $('#trackHudTitle').textContent = `${o.serviceLabel} #${o.displayId || o.id}`;
  $('#trackHudDist').textContent = postponed ? '等待调度安排' : transfer ? '已转陆运' : o.status === 'delivered' ? '已送达'
    : o.status === 'partial' ? `部分取消 · 已送达 ${o.deliveredCount}/${o.splitCount}` : `${targetPrefix} ${distShort}`;
  $('#trackStage').textContent = stageTitle;
  $('#trackEta').textContent =
    postponed || transfer ? d.tracking?.stageLabel :
    o.status === 'delivered'
      ? '无人机已完成本次服务，感谢使用翼联新农'
      : etaSec != null && etaSec > 0
      ? (allPickup ? `预计约 ${etaSec} 秒到达取货点装货` : `预计约 ${etaSec} 秒后${(o.splitCount || 1) > 1 ? '全部' : ''}到达终点`)
      : estFlightSec
      ? `正在智能匹配机体，预计飞行约 ${estFlightSec} 秒`
      : '正在规划最优防撞低空航线...';
  $('#trackDistNum').textContent = o.status === 'delivered' ? '0' : distText;
  $('#trackDistLbl').textContent = distUnit;
  $('#trackBarFill').style.width = `${pct}%`;

  $('#ts2').classList.toggle('done', o.status !== 'pending' && o.status !== 'cancelled');
  $('#ts3').classList.toggle('done', stageKey === 'to_dest' || stageKey === 'delivering' || (!allPickup && o.status === 'in_flight') || o.status === 'delivered');
  $('#ts4').classList.toggle('done', o.status === 'delivered');

  const allDroneIds = [...new Set((o.sorties || []).map((s) => s.droneId).filter(Boolean).concat(drones.map((x) => x.id)))];
  const flyingIds = drones.map((x) => x.id);
  $('#trackDroneId').textContent = postponed || transfer ? '暂停飞行' : (o.splitCount || 1) > 1
    ? (o.status === 'delivered'
        ? `${allDroneIds.join(' / ')} (全部已到达)`
        : `${flyingIds.length ? flyingIds.join(' + ') : '等待补充派飞'} (已达${o.deliveredCount || 0}/${o.splitCount})`)
    : (live?.id ? `${live.id} (T100S)` : (o.status === 'delivered' && allDroneIds[0] ? `${allDroneIds[0]} (已到达)` : '智能匹配中'));
  $('#trackAltSpd').textContent = focusedDrone ? `${Math.round(focusedDrone.alt || 0)} m · ${(focusedDrone.speedMps || 0).toFixed(1)} m/s` : '-- m · -- m/s';
  $('#trackBatt').textContent = focusedDrone ? `${Math.round(focusedDrone.battery || 100)}%` : '--%';
  $('#trackRouteTxt').textContent = `${o.weightKg}kg · ${fromPt?.name || '起点'} → ${o.plotName || toPt?.name || '终点'} · ¥${o.amount}`;

  const sortiesEl = $('#trackSorties');
  if (sortiesEl) {
    if ((o.splitCount || 1) > 1 && Array.isArray(o.sorties) && o.sorties.length) {
      sortiesEl.style.display = 'flex';
      sortiesEl.innerHTML = o.sorties.map((s) => {
        const liveSse = Object.values(state.liveDrones).find((dr) => dr && dr.orderId === s.orderId);
        const did = liveSse?.id || s.droneId || `架次${s.splitIdx}`;
        if (s.status === 'delivered') {
          return `<span class="sortie-chip done">✓ ${did} 已送达</span>`;
        }
        if (s.status === 'cancelled') {
          return `<span class="sortie-chip pending">${did} 已取消</span>`;
        }
        if (liveSse && isDroneStillEnroute(liveSse)) {
          const info = droneLegInfo(liveSse, fromPt, toPt);
          const dm = info.dist != null ? `${Math.round(info.dist)}m` : '飞行中';
          const focusedCls = state.trackMode === 'follow' && state.trackFollowDroneId === did ? ' style="box-shadow:0 0 0 2px #ff9f1c"' : '';
          return `<span class="sortie-chip flying" data-focus-drone="${did}"${focusedCls} title="点击跟随 ${did}">🛸 ${did} ${info.isPickup ? '去取货' : '距终点'} ${dm}</span>`;
        }
        return `<span class="sortie-chip pending">⏳ ${did} 待起飞</span>`;
      }).join('');
      sortiesEl.querySelectorAll('[data-focus-drone]').forEach((chip) => {
        chip.style.cursor = 'pointer';
        chip.addEventListener('click', () => {
          state.trackMode = 'follow';
          state.trackFollowDroneId = chip.dataset.focusDrone;
          syncTrackControlsUI();
          updateTrackSheet();
          drawTrackMap();
        });
      });
    } else {
      sortiesEl.style.display = 'none';
      sortiesEl.innerHTML = '';
    }
  }
}

function drawTrackMap() {
  const canvas = $('#trackCanvas');
  const wrap = $('#trackMapWrap');
  if (!canvas || !wrap || !state.trackOrderId) return;
  const rect = wrap.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = rect.width;
  const H = rect.height;

  ctx.fillStyle = '#142a25';
  ctx.fillRect(0, 0, W, H);

  const d = state.trackData;
  const fromPt = d?.order?.from || { name: '起点', lon: 106.006, lat: 31.469 };
  const toPt = d?.order?.to || { name: '终点', lon: 106.014, lat: 31.474 };
  const liveList = collectTrackDrones(d).filter((x) => Number.isFinite(x.lon) && Number.isFinite(x.lat));
  const primaryLive = (state.trackFollowDroneId && liveList.find((x) => x.id === state.trackFollowDroneId))
    || liveList[0]
    || null;
  if (state.trackMode === 'follow' && primaryLive && state.trackFollowDroneId !== primaryLive.id) {
    state.trackFollowDroneId = primaryLive.id;
  }

  // 计算视野（囊括起点、终点与该单全部执行无人机，支持自由缩放与多机切换跟随）
  const pts = [fromPt, toPt, ...liveList];
  const zoomMul = trackCamView.zoomMul || 1;

  let targetCX, targetCY, targetPx;
  if (state.trackMode === 'pan' && trackCamView.cx !== null) {
    targetCX = trackCamView.cx;
    targetCY = trackCamView.cy;
    targetPx = Math.max(36, Math.min(480, (trackCamView.fitPx || 200) * zoomMul));
  } else if (state.trackMode === 'follow' && primaryLive) {
    targetCX = lon2tileX(primaryLive.lon, TRACK_Z);
    targetCY = lat2tileY(primaryLive.lat, TRACK_Z);
    trackCamView.fitPx = 260;
    targetPx = Math.max(36, Math.min(480, 260 * zoomMul));
  } else {
    const xs = pts.map((p) => lon2tileX(p.lon, TRACK_Z));
    const ys = pts.map((p) => lat2tileY(p.lat, TRACK_Z));
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    targetCX = (minX + maxX) / 2;
    targetCY = (minY + maxY) / 2;
    const rawSpanX = Math.max(0.45, maxX - minX);
    const rawSpanY = Math.max(0.45, maxY - minY);
    // 只要仍在配送途中，只允许随新入场机体平滑扩大视野，不在某一架到达时突然回缩缩放
    if (liveList.length > 0 || arrivedAnims.size > 0) {
      trackCamView.spanX = Math.max(trackCamView.spanX || 0, rawSpanX);
      trackCamView.spanY = Math.max(trackCamView.spanY || 0, rawSpanY);
    } else {
      trackCamView.spanX = rawSpanX;
      trackCamView.spanY = rawSpanY;
    }
    const spanX = Math.max(0.45, trackCamView.spanX);
    const spanY = Math.max(0.45, trackCamView.spanY);
    const fitPx = Math.max(42, Math.min(300, Math.min((W * 0.62) / spanX, (H * 0.52) / spanY)));
    trackCamView.fitPx = fitPx;
    targetPx = Math.max(36, Math.min(480, fitPx * zoomMul));
  }

  const nowCam = performance.now();
  const camDt = trackCamView.lastAt ? Math.min(0.05, Math.max(0.004, (nowCam - trackCamView.lastAt) / 1000)) : 0.016;
  trackCamView.lastAt = nowCam;
  if (trackCamView.cx === null || trackCamView.px === null) {
    trackCamView.cx = targetCX;
    trackCamView.cy = targetCY;
    trackCamView.px = targetPx;
  } else if (state.trackMode === 'pan') {
    trackCamView.cx = targetCX;
    trackCamView.cy = targetCY;
    trackCamView.px += (targetPx - trackCamView.px) * (1 - Math.exp(-12 * camDt));
  } else {
    const camAlpha = 1 - Math.exp(-5.0 * camDt);
    trackCamView.cx += (targetCX - trackCamView.cx) * camAlpha;
    trackCamView.cy += (targetCY - trackCamView.cy) * camAlpha;
    trackCamView.px += (targetPx - trackCamView.px) * camAlpha;
  }
  trackCamView._appliedZoom = zoomMul;
  const centerTX = trackCamView.cx;
  const centerTY = trackCamView.cy;
  const pxPerTile = trackCamView.px;

  const toPx = (lon, lat) => [
    W / 2 + (lon2tileX(lon, TRACK_Z) - centerTX) * pxPerTile,
    H / 2 + (lat2tileY(lat, TRACK_Z) - centerTY) * pxPerTile,
  ];

  // 1. 绘制真实彭城坝 z17 卫星底图瓦片
  const tLeft = Math.floor(centerTX - W / 2 / pxPerTile) - 1;
  const tRight = Math.floor(centerTX + W / 2 / pxPerTile) + 1;
  const tTop = Math.floor(centerTY - H / 2 / pxPerTile) - 1;
  const tBottom = Math.floor(centerTY + H / 2 / pxPerTile) + 1;

  for (let tx = tLeft; tx <= tRight; tx++) {
    for (let ty = tTop; ty <= tBottom; ty++) {
      const img = getSatTile(tx, ty);
      const dx = W / 2 + (tx - centerTX) * pxPerTile;
      const dy = H / 2 + (ty - centerTY) * pxPerTile;
      if (img) {
        ctx.drawImage(img, dx, dy, pxPerTile + 0.8, pxPerTile + 0.8);
      }
    }
  }

  // 轻微深青压暗层，让航线与无人机图标如美团配送地图般高亮清晰
  ctx.fillStyle = 'rgba(8, 22, 19, 0.22)';
  ctx.fillRect(0, 0, W, H);

  // 2. 起降点小标记
  if (d?.ports) {
    for (const p of d.ports) {
      const [px, py] = toPx(p.lon, p.lat);
      ctx.beginPath();
      ctx.arc(px, py, 3, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.fill();
    }
  }

  const [fx, fy] = toPx(fromPt.lon, fromPt.lat);
  const [tx, ty] = toPx(toPt.lon, toPt.lat);

  // 3. 计划航线虚线（起 -> 终）
  ctx.save();
  ctx.setLineDash([7, 6]);
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.beginPath();
  ctx.moveTo(fx, fy);
  ctx.lineTo(tx, ty);
  ctx.stroke();
  ctx.restore();

  // 绘制每架执飞无人机到当前目标点（取货前连往取货点，取货后连往终点）的引导线
  for (const dr of liveList) {
    const [dx, dy] = toPx(dr.lon, dr.lat);
    const info = droneLegInfo(dr, fromPt, toPt);
    const [gx, gy] = info.isPickup ? [fx, fy] : [tx, ty];
    ctx.save();
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    if (info.isPickup) {
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = '#38bdf8';
      ctx.shadowColor = 'rgba(56, 189, 248, 0.55)';
    } else {
      ctx.strokeStyle = '#ff9f1c';
      ctx.shadowColor = 'rgba(255, 159, 28, 0.55)';
    }
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(dx, dy);
    ctx.lineTo(gx, gy);
    ctx.stroke();
    ctx.restore();
  }

  // 4. 绘制「取」起点气泡与「终」目的地气泡
  drawPin(ctx, fx, fy, '取', '#0f524a', fromPt.name);
  drawPin(ctx, tx, ty, '终', '#e67e22', toPt.name);

  // 5. 同屏绘制全部协同无人机图标与距离气泡
  const sortieIds = new Set((d?.order?.sorties || []).map((s) => s.orderId));
  sortieIds.add(d?.order?.id);
  lastRenderedDrones = [];
  liveList.forEach((dr, idx) => {
    const [dx, dy] = toPx(dr.lon, dr.lat);
    lastRenderedDrones.push({ id: dr.id, px: dx, py: dy });
    const isFocused = state.trackMode === 'follow' && primaryLive && dr.id === primaryLive.id;
    const pulse = (isFocused ? 21 : 18) + Math.sin(pulsePhase + idx) * 6;
    ctx.beginPath();
    ctx.arc(dx, dy, pulse, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 179, 71, 0.24)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(dx, dy, 12, 0, Math.PI * 2);
    ctx.fillStyle = '#0b3b36';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ffd18a';
    ctx.stroke();

    ctx.save();
    ctx.translate(dx, dy);
    ctx.rotate(((dr.heading || 0) * Math.PI) / 180);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(-6, -6); ctx.lineTo(6, 6);
    ctx.moveTo(6, -6); ctx.lineTo(-6, 6);
    ctx.stroke();
    ctx.fillStyle = '#ff9f1c';
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(3.5, -2);
    ctx.lineTo(-3.5, -2);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    const legInfo = droneLegInfo(dr, fromPt, toPt);
    const dM = legInfo.dist;
    const label = d?.order?.status === 'delivered'
      ? `${dr.id} · 已送达`
      : `${dr.id} · ${legInfo.label} ${dM >= 1000 ? (dM / 1000).toFixed(2) + 'km' : dM + 'm'}`;
    ctx.font = 'bold 11px "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = ctx.measureText(label).width + 16;
    const bx = Math.max(8, Math.min(W - tw - 8, dx - tw / 2));
    const by = dy - 38 - (idx % 2) * 24;
    ctx.fillStyle = 'rgba(11, 59, 54, 0.94)';
    roundRect(ctx, bx, by, tw, 22, 11);
    ctx.fill();
    ctx.strokeStyle = '#ffd18a';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + tw / 2, by + 11.5);
  });

  // 6. 已到达终点的无人机：柔和降落水波纹 + 绿色淡出动画（不再突兀闪没）
  const nowAnim = performance.now();
  let arrivedRenderIdx = 0;
  for (const [k, anim] of arrivedAnims.entries()) {
    const elapsed = nowAnim - anim.startedAt;
    if (elapsed >= anim.durMs) {
      arrivedAnims.delete(k);
      continue;
    }
    const u = Math.max(0, Math.min(1, elapsed / anim.durMs));
    const glide = Math.min(1, u / 0.25);
    const easeGlide = glide * (2 - glide);
    const curLon = (anim.startLon ?? toPt.lon) + (toPt.lon - (anim.startLon ?? toPt.lon)) * easeGlide;
    const curLat = (anim.startLat ?? toPt.lat) + (toPt.lat - (anim.startLat ?? toPt.lat)) * easeGlide;
    const [ax, ay] = toPx(curLon, curLat);
    const alpha = u < 0.55 ? 1 : Math.max(0, 1 - (u - 0.55) / 0.45);
    const scale = 1 - 0.28 * u;

    ctx.save();
    ctx.globalAlpha = alpha;

    // 地面绿色到达水波纹扩散
    const rippleR = 14 + u * 36;
    ctx.beginPath();
    ctx.arc(ax, ay, rippleR, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(52, 211, 153, ${(1 - u) * 0.85})`;
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.translate(ax, ay);
    ctx.scale(scale, scale);

    ctx.beginPath();
    ctx.arc(0, 0, 12, 0, Math.PI * 2);
    ctx.fillStyle = '#0d5e45';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#6ee7b7';
    ctx.stroke();

    ctx.rotate(((anim.heading || 0) * Math.PI) / 180);
    ctx.strokeStyle = '#ecfdf5';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(-6, -6); ctx.lineTo(6, 6);
    ctx.moveTo(6, -6); ctx.lineTo(-6, 6);
    ctx.stroke();
    ctx.restore();

    // 绿色「已送达 ✓」提示气泡轻微上浮淡出
    ctx.save();
    ctx.globalAlpha = alpha;
    const doneLabel = `✓ ${anim.droneId} · 已送达`;
    ctx.font = 'bold 11px "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = ctx.measureText(doneLabel).width + 16;
    const bx = Math.max(8, Math.min(W - tw - 8, ax - tw / 2));
    const by = ay - 40 - u * 12 - (arrivedRenderIdx % 2) * 24;
    ctx.fillStyle = 'rgba(13, 94, 69, 0.95)';
    roundRect(ctx, bx, by, tw, 22, 11);
    ctx.fill();
    ctx.strokeStyle = '#6ee7b7';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#ecfdf5';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(doneLabel, bx + tw / 2, by + 11.5);
    ctx.restore();
    arrivedRenderIdx++;
  }

  // 全部架次送达后，在终点保持柔和的绿色完成光环
  if (d?.order?.status === 'delivered' && arrivedAnims.size === 0) {
    const haloR = 16 + Math.sin(pulsePhase) * 4;
    ctx.beginPath();
    ctx.arc(tx, ty, haloR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(52, 211, 153, 0.18)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(110, 231, 183, 0.65)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function drawPin(ctx, x, y, char, color, name) {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.35)';
  ctx.shadowBlur = 8;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, 12, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = '#fff';
  ctx.font = 'bold 11px "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(char, x, y + 0.5);

  if (name) {
    ctx.font = '600 10.5px "PingFang SC", sans-serif';
    const w = ctx.measureText(name).width + 10;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    roundRect(ctx, x - w / 2, y + 15, w, 17, 6);
    ctx.fill();
    ctx.fillStyle = '#182421';
    ctx.fillText(name, x, y + 24);
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

let streamEs = null;
let streamToken = '';
export function startLiveStream() {
  if (!state.token) return;
  if (streamEs && streamToken === state.token) return;
  try { streamEs?.close(); } catch {}
  streamToken = state.token;
  const handleSnap = (snap) => {
    if (Array.isArray(snap.drones)) {
      for (const dr of snap.drones) {
        state.liveDrones[dr.id] = dr;
      }
      if (state.trackOrderId && state.trackData) {
        updateTrackSheet();
      }
      if (state.tab === 'orders') {
        // 实时刷新活动卡片的距离文本，不重置滚屏状态
        $$('[data-track].oc-track-bar').forEach((bar) => {
          const oid = bar.dataset.track;
          const ord = state.orders.find((x) => x.id === oid);
          if (!ord) return;
          const pIds = undeliveredSortieSet(ord);
          const liveArr = Object.values(state.liveDrones).filter(
            (dr) => isDroneStillEnroute(dr) && pIds.has(dr.orderId) && (dr.legDistM != null || dr.distToDestM != null)
          );
          if (liveArr.length) {
            const allPick = liveArr.every((x) => x.legTarget === 'pickup');
            const maxD = Math.max(...liveArr.map((x) => (allPick ? (x.distToPickupM ?? x.legDistM ?? 0) : (x.legDistM ?? x.distToDestM ?? 0))));
            const etas = liveArr.map((x) => (allPick ? (x.legEtaSec ?? x.etaSec) : (x.legEtaSec ?? x.etaSec))).filter((v) => v != null && v > 0);
            const maxEta = etas.length ? Math.max(...etas) : null;
            const dt = maxD >= 1000 ? `${(maxD / 1000).toFixed(2)} km` : `${Math.round(maxD)} m`;
            const eta = maxEta != null ? ` · 约 ${maxEta} 秒${allPick ? '到达取货点' : '到达'}` : '';
            bar.firstElementChild.innerHTML = `🛰️ ${allPick ? '距取货点' : '距终点'} <b>${dt}</b>${eta}`;
          }
        });
      }
    }
  };

  try {
    const url = `/api/miniapp/stream?token=${encodeURIComponent(state.token)}`;
    streamEs = new EventSource(url);
    streamEs.onmessage = (ev) => handleSnap(JSON.parse(ev.data));
  } catch (e) {
    console.warn('SSE unavailable', e);
  }
}
