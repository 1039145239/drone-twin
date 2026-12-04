// 共享面板状态、基础 DOM 工具、成本参数防抖保存、无人机档案卡与公共运力池
const $ = (sel, root = document) => root.querySelector(sel);

export const state = {
  role: 'C',
  cDispatchMode: 'auto', // 'auto' | 'confirm_b'
  cDispatchNotice: '',
  cLiveFormOpen: false,
  animateMiniForm: false,
  cOrderSortiePick: {}, // { orderId: droneId }
  bHolder: 'B-' + Math.random().toString(36).slice(2, 6),
  bPopupMinimized: new Set(),
  bPreflightRequests: new Set(),
  bPopupRenderKey: null,
  cost: null,
  costDraft: {},
  costSaveStatus: '修改后自动保存，供 C 岗撮合使用',
  ledger: [],
  analytics: null,
  selectedVillage: null,
  snapshot: null,
  orders: [],
  ports: [],
  events: [],
  capacity: null,
  selected: null,
  pending: null,
  gateAnimStep: 5,
  gateAnimTimer: null,
  pendingSettle: [],
  selectedDrone: null,
  aTab: 'dash',
  forecast: { online: 3200, ctr: 66, cvr: 10 },
  pricing: { weight: 30, km: 8 },
  cfg: null,
  fleetSize: 4,
  perSortie: 4,
  report: null,
  bCamMode: null,
  uiLockUntil: 0,
  manualJoyDragging: false,
  joyLeft: { x: 0, y: 0 },
  joyRight: { x: 0, y: 0 },
};

let drawHook = null;
let refreshBottomHook = null;
let refreshCostViewHook = null;
let refreshOpenMatchHook = null;

export function setDrawHook(fn) { drawHook = fn; }
export function setRefreshBottomHook(fn) { refreshBottomHook = fn; }
export function setRefreshCostViewHook(fn) { refreshCostViewHook = fn; }
export function setRefreshOpenMatchHook(fn) { refreshOpenMatchHook = fn; }

export function drawAll() {
  drawHook?.();
}

export function refreshBottom() {
  refreshBottomHook?.();
}

export { $ };

export async function refreshAExtras() {
  try {
    const [l, a] = await Promise.all([
      fetch('/api/a/ledger', { cache: 'no-store' }).then((r) => r.json()),
      fetch('/api/a/analytics', { cache: 'no-store' }).then((r) => r.json()),
    ]);
    state.ledger = l.devices || [];
    state.analytics = a;
  } catch {}
}

export async function refreshOrders() {
  try {
    const r = await fetch('/api/orders?limit=25', { cache: 'no-store' });
    if (r.ok) state.orders = (await r.json()).orders || [];
  } catch (e) {
    /* ignore */
  }
}

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// ---------------- 成本计算（与 A 岗口径一致） ----------------
export function calcCost(p) {
  const depreciation = p.purchase_price / p.amort_years;
  const perTripBattery = p.battery_price / p.battery_cycles;
  const annualBattery = perTripBattery * (p.battery_count || 1) * p.annual_trips;
  const fixed = depreciation + annualBattery + p.insurance_year + p.pilot_year;
  const perTrip = p.annual_trips > 0 ? fixed / p.annual_trips : 0;
  const margin = p.revenue_trip - perTrip;
  const breakeven = p.revenue_trip > 0 ? Math.ceil(fixed / p.revenue_trip) : 0;
  // 利用率 = 年作业天数 / 365（与逐字稿 11.5% 口径一致）
  const util = p.annual_trips / 365;
  return { depreciation, perTripBattery, annualBattery, fixed, perTrip, margin, breakeven, util };
}

export const fmt = (n, d = 0) =>
  Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });


// ---------------- 参数落库（防抖） ----------------
let saveTimer = null;
let saveState = 'idle'; // idle | saving | saved | error
let costWrite = Promise.resolve();
let costEditRevision = 0;

function showCostSaveStatus(status, message) {
  saveState = status;
  state.costSaveStatus = message;
  const notice = document.getElementById('a-cost-status');
  if (notice) notice.textContent = message;
  refreshBottom();
}

export async function reloadCost() {
  const [cost, analytics] = await Promise.all([
    fetch('/api/cost', { cache: 'no-store' }),
    fetch('/api/a/analytics', { cache: 'no-store' }),
  ]);
  if (!cost.ok || !analytics.ok) throw new Error('成本结果读取失败');
  [state.cost, state.analytics] = await Promise.all([cost.json(), analytics.json()]);
  await Promise.all([refreshCostViewHook?.(), refreshOpenMatchHook?.()]);
}

export function scheduleSave(field, value) {
  state.costDraft[field] = value;
  const revision = ++costEditRevision;
  showCostSaveStatus('saving', '正在保存成本参数…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    costWrite = costWrite.then(async () => {
      if (revision !== costEditRevision) return;
      const changes = { ...state.costDraft };
      let saved = false;
      try {
        const res = await fetch('/api/cost/param', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(changes),
        });
        if (!res.ok) throw new Error((await res.json()).error || '成本参数保存失败');
        saved = true;
        for (const [key, sent] of Object.entries(changes)) {
          if (state.costDraft[key] === sent) delete state.costDraft[key];
        }
        await reloadCost();
        if (revision === costEditRevision) showCostSaveStatus('saved', '已保存，结果已刷新');
      } catch (error) {
        if (revision !== costEditRevision) return;
        showCostSaveStatus('error', saved ? '已保存，结果刷新失败，请刷新页面' : `保存失败 · ${error.message}`);
      }
    });
  }, 600);
}

export function resetCost() {
  clearTimeout(saveTimer);
  const revision = ++costEditRevision;
  state.costDraft = {};
  showCostSaveStatus('saving', '正在还原基线…');
  costWrite = costWrite.then(async () => {
    try {
      const res = await fetch('/api/cost/reset', { method: 'POST' });
      if (!res.ok) throw new Error((await res.json()).error || '基线还原失败');
      await reloadCost();
      if (revision === costEditRevision) {
        showCostSaveStatus('saved', '已还原基线，结果已刷新');
        drawAll();
      }
    } catch (error) {
      if (revision === costEditRevision) showCostSaveStatus('error', `还原或刷新失败 · ${error.message}`);
    }
  });
  return costWrite;
}

export function getSaveState() {
  return saveState;
}

let snapInFlight = null;
export async function refreshSnapshot() {
  if (snapInFlight) return snapInFlight;
  snapInFlight = (async () => {
    try {
      const r = await fetch('/api/snapshot', { cache: 'no-store' });
      if (r.ok) state.snapshot = await r.json();
    } catch (e) {
      /* ignore */
    } finally {
      snapInFlight = null;
    }
  })();
  return snapInFlight;
}

// ---------------- 选中机详情卡（融合 A 岗全档案 + 本次规划明细） ----------------
export const KIND_STATUS = {
  idle: '待机可接单', awaiting_b: '待B确认', loading: '装货备飞', takeoff: '起飞爬升', enroute: '航线巡航',
  hovering: '悬停作业', returning: '自动返航', landing: '进场降落', charging: '充电中',
  manual: 'B岗驾驶中', standby: '备降离线', fault: '维修/故障',
};

export function findDrone(id) {
  const list = state.snapshot?.drones || [];
  return list.find((d) => d.id === id) || null;
}

export function fmtClockShort(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function openDroneDetailModal(droneId) {
  const d = findDrone(droneId);
  const modal = document.getElementById('wb-modal');
  const box = document.getElementById('wb-box');
  if (!d || !modal || !box) return;
  modal.classList.add('open');

  const pm = d.planMeta;
  const healthBrief =
    d.status === 'fault' ? '动力系统待检修，已禁止接单'
    : d.isAged ? `老年机预警（电池循环 ${d.batteryCycles}/300 超 60%，长距单自动降权）`
    : d.healthScore >= 85 ? '健康状态优良，全空域适飞'
    : '关注状态，建议近期安排常规维保';

  box.innerHTML = `
    <div class="wb-head">
      <div>
        <h3 style="margin:0;color:#fff;font-size:16px">${d.id} · ${d.model} · 融合档案与任务规划</h3>
        <div class="muted small" style="margin-top:3px">数据同源 A 岗台账 + C 岗实时规划 + B 岗飞控状态</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <span class="badge ${d.manual ? 'warn' : d.isAged ? 'warn' : d.status === 'fault' ? 'bad' : 'ok'}">${d.manual ? '🔒 B岗驾驶中·锁定' : d.isAged ? '⚠ 老年机预警' : KIND_STATUS[d.status] || d.status}</span>
        <button class="cmd tiny warn" id="ddm-close">关闭 ✕</button>
      </div>
    </div>
    <div class="wb-grid" style="grid-template-columns:1fr 1fr;margin-top:0">
      <div class="wb-card">
        <h4 class="panel-title" style="margin-bottom:8px">① A 岗全生命周期档案</h4>
        <div class="kv"><span class="k">累计飞次 / 作业天数</span><b class="v">${d.totalFlights} 次 · ${d.opsDays} 天</b></div>
        <div class="kv"><span class="k">机龄 / 准入状态</span><b class="v">${d.ageYears} 年 · ${d.reviewStatus === 'approved' ? '已准入' : d.reviewStatus}</b></div>
        <div class="kv"><span class="k">最大载重 / 作业半径</span><b class="v">${d.maxPayloadKg} kg · ${d.radiusKm} km</b></div>
        <div class="kv"><span class="k">剩余电量 / 估算续航</span><b class="v">${Number(d.battery).toFixed(1)}% · ${d.rangeKm} km</b></div>
        <div class="kv"><span class="k">电池循环寿命</span><b class="v ${d.isAged ? 'bad' : ''}">${d.batteryCycles} / 300 次${d.isAged ? ' (老年机)' : ''}</b></div>
        <div class="kv"><span class="k">空域权限 / 常驻站点</span><b class="v">${d.airspaceZone} · ${d.homeName || d.homeId || '—'}</b></div>
        <div class="kv"><span class="k">本周可服务档期</span><b class="v">${d.weeklySlots}</b></div>
        <div class="kv"><span class="k">A岗单次成本</span><b class="v">${Number.isFinite(d.unitCost) ? `¥${d.unitCost}/次` : '待读取'}</b></div>
        <div class="kv"><span class="k">健康简述 (${d.healthScore}分)</span><b class="v">${healthBrief}</b></div>
      </div>
      <div class="wb-card">
        <h4 class="panel-title" style="margin-bottom:8px">② 本次任务规划与实时遥测</h4>
        ${pm ? `
          <div class="kv"><span class="k">关联订单 / 模式</span><b class="v">${pm.orderId} · ${pm.dispatchMode === 'confirm_b' ? 'B岗确认飞行' : '指令自动飞行'}</b></div>
          <div class="kv"><span class="k">规划航线</span><b class="v">${pm.fromName} → ${pm.toName}</b></div>
          <div class="kv"><span class="k">预计起飞 / 预计送达</span><b class="v">${fmtClockShort(Date.now())} / ${fmtClockShort(pm.etaTargetAt)} (${pm.etaSec}s)</b></div>
          <div class="kv"><span class="k">航线总里程 / 预估耗电</span><b class="v">${pm.routeDistM} m · ${pm.estBatteryPct}%</b></div>
        ` : `<div class="muted small" style="margin-bottom:10px">当前无在途派单任务，停靠于 ${d.locationName || '机巢'}。</div>`}
        <div class="kv"><span class="k">当前实时位置</span><b class="v">${d.locationName} (${Number(d.lon).toFixed(4)}, ${Number(d.lat).toFixed(4)})</b></div>
        <div class="kv"><span class="k">速度 / 相对高度</span><b class="v">${(Number(d.speedMps || 0) * 3.6).toFixed(1)} km/h · ${Math.round(d.alt)} m</b></div>
        <div class="kv"><span class="k">载荷锁止状态</span><b class="v">${d.payloadLoaded ? '已挂载货物' : '空载'} · ${d.hatchLocked ? '已锁止' : '解锁'}</b></div>
      </div>
    </div>
  `;
  box.querySelector('#ddm-close')?.addEventListener('click', () => modal.classList.remove('open'));
}

export function renderDroneCard(box, role) {
  const d = findDrone(state.selectedDrone);
  if (!d) return false;

  const head = el('div', 'panel-head');
  head.append(el('h3', 'panel-title', `${d.id} · ${d.model || 'DJI T100S'}`));
  const headBtns = el('div', '');
  headBtns.style.display = 'flex';
  headBtns.style.gap = '4px';
  const detailBtn = el('button', 'cmd tiny', '全档案/规划');
  detailBtn.addEventListener('click', () => openDroneDetailModal(d.id));
  const close = el('button', 'cmd tiny', '取消');
  close.addEventListener('click', () => {
    state.selectedDrone = null;
    state.bCamMode = null;
    window.dispatchEvent(new CustomEvent('twin:select', { detail: { id: null } }));
    window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: null } }));
    drawAll();
  });
  headBtns.append(detailBtn, close);
  head.append(headBtns);
  box.append(head);

  const spd = Number(d.speedMps || 0);
  const isPickup = d.legTarget === 'pickup';
  const targetDist = isPickup ? d.legDistM : d.distToDestM;
  const targetEta = isPickup ? d.legEtaSec : d.etaSec;
  const rows = [
    ['系统状态', (d.manual ? '🔒 B岗驾驶中·锁定' : KIND_STATUS[d.status] || d.status) + (d.isAged ? ' (老年机)' : '')],
    ['剩余电量 / 续航', `${Number(d.battery).toFixed(1)}% · ${d.rangeKm ?? ((d.battery / 100) * 9).toFixed(1)} km`],
    ['电池循环 / 载重', `${d.batteryCycles ?? 80}/300 次 · ${d.maxPayloadKg} kg`],
    ['速度 / 高度', `${(spd * 3.6).toFixed(1)} km/h (${spd.toFixed(1)}m/s) · ${Math.round(d.alt)} m`],
    [isPickup ? '距取货点 / ETA' : '距终点 / ETA', targetDist ? `${targetDist}m · ${targetEta}s` : '—'],
    ['当前位置 / 航段', d.fromId && d.toId ? `${d.fromId} → ${d.toId}` : (d.locationName || d.homeName || '机巢')],
    ['本周档期 / 健康', `${d.weeklySlots || '全周'} · ${d.healthScore ?? 94}分`],
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', k));
    const cls = (k.includes('电量') && d.battery < 30) || d.status === 'fault' ? 'v bad' : 'v';
    row.append(el('b', cls, String(v)));
    box.append(row);
  }

  if (role === 'C') {
    const camRow = el('div', 'ctrl-row');
    camRow.style.marginTop = '8px';
    const isChase = state.bCamMode === 'chase';
    const chaseBtn = el('button', 'ctrl small' + (isChase ? ' on' : ''), isChase ? '第三人称追尾中' : '第三人称追尾');
    chaseBtn.addEventListener('click', () => {
      state.bCamMode = 'chase';
      window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: d.id, mode: 'chase' } }));
      drawAll();
    });
    camRow.append(chaseBtn);
    if (state.bCamMode) {
      const freeBtn = el('button', 'ctrl small', '退出追踪');
      freeBtn.style.flex = '0.75';
      freeBtn.addEventListener('click', () => {
        state.bCamMode = null;
        window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: null } }));
        drawAll();
      });
      camRow.append(freeBtn);
    }
    box.append(camRow);
  }

  if (role === 'B') {
    const mk = (label, fn, warn) => {
      const b = el('button', 'cmd' + (warn ? ' warn' : ''), label);
      b.addEventListener('click', async () => {
        await fn();
        await refreshSnapshot();
        drawAll();
      });
      box.append(b);
    };
    if (state.manualId === d.id) {
      mk('交还控制', () => releaseManual(), true);
      box.append(el('div', 'key-hint', 'W/S 前进后退 · A/D 偏航 · Q/E 横移 · ↑↓ 升降'));
    } else {
      mk('手动接管', () => startManual(d.id));
      mk('自主返航', () => sendCmd(d.id, 'return'));
      mk('原地降落', () => sendCmd(d.id, 'land'));
    }
  }

  return true;
}

export async function sendCmd(droneId, cmd) {
  try {
    const r = await fetch('/api/drone/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ droneId, cmd, source: 'B' }),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

export function bindPreflightButton(button, order, actor = 'B') {
  const key = order.taskId ?? order.id;
  if (state.bPreflightRequests.has(key)) {
    button.disabled = true;
    button.textContent = '安检放行中…';
    return;
  }
  if (order.preflightOk === false) {
    button.disabled = true;
    button.title = order.preflightBlockers.join('、');
    return;
  }
  button.addEventListener('click', async () => {
    if (state.bPreflightRequests.has(key)) return;
    state.bPreflightRequests.add(key);
    button.disabled = true;
    button.textContent = '安检放行中…';
    try {
      const res = await fetch('/api/b/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id, taskId: order.taskId, actor }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '安检放行失败');
    } catch (error) {
      alert(error.message);
    } finally {
      state.bPreflightRequests.delete(key);
      await refreshSnapshot();
      drawAll();
    }
  });
}

// ---------------- 运力池（C / B 共用：100% 源自 A 岗档案 + 五色统计 + 老年机标黄） ----------------
export function classifyPoolBucket(d) {
  if (d.status === 'fault' || d.landed) return 'red';
  if (['loading', 'takeoff', 'enroute', 'hovering', 'returning', 'landing', 'awaiting_b', 'manual'].includes(d.status)) return 'blue';
  if (d.status === 'standby' || (d.reviewStatus && d.reviewStatus !== 'approved')) return 'gray';
  if (d.status === 'charging' || d.isAged) return 'yellow';
  return 'green';
}

export function renderPool(box, onPick) {
  const snap = state.snapshot || { drones: [] };
  const rawList = snap.drones || [];
  const list = rawList.filter((d) => !d.reviewStatus || d.reviewStatus === 'approved');
  const pendingReviewCnt = rawList.length - list.length;
  box.append(el('h3', 'panel-title', `运力池 · 当前接入 ${list.length} 架` + (pendingReviewCnt > 0 ? ` (${pendingReviewCnt}待审)` : '')));
  if (!list.length) {
    box.append(el('div', 'muted small', '暂无运力'));
    return;
  }

  const buckets = { green: 0, blue: 0, gray: 0, yellow: 0, red: 0 };
  for (const d of list) buckets[classifyPoolBucket(d)]++;
  const total = Math.max(1, list.length);

  const summary = el('div', 'pool-summary');
  const bar = el('div', 'pool-bar');
  const palette = [
    ['green', '#2be08a', '待机'],
    ['blue', '#28d7ff', '作业中'],
    ['yellow', '#ffb020', '充电/老年'],
    ['gray', '#7a8699', '占用/离线'],
    ['red', '#ff4d5e', '维修/故障'],
  ];
  for (const [k, color] of palette) {
    if (!buckets[k]) continue;
    const seg = el('i', '');
    seg.style.width = ((buckets[k] / total) * 100).toFixed(1) + '%';
    seg.style.background = color;
    seg.style.display = 'block';
    seg.style.height = '100%';
    bar.append(seg);
  }
  const counts = el('div', 'pool-counts');
  for (const [k, color, label] of palette) {
    const s = document.createElement('span');
    s.innerHTML = `<i style="background:${color}"></i>${label} <b>${buckets[k]}</b>`;
    counts.append(s);
  }
  summary.append(bar, counts);
  box.append(summary);

  for (const d of list) {
    const bucket = classifyPoolBucket(d);
    const isLocked = d.manual || d.status === 'manual';
    const row = el(
      'div',
      'unit-card' +
        (state.selectedDrone === d.id ? ' picked' : '') +
        (d.isAged && !isLocked ? ' aged-row' : '') +
        (isLocked ? ' locked-row' : '')
    );

    const top = el('div', 'unit-top');
    const dotColor =
      bucket === 'green' ? '#2be08a' :
      bucket === 'blue' ? '#28d7ff' :
      bucket === 'yellow' ? '#ffb020' :
      bucket === 'red' ? '#ff4d5e' : '#7a8699';
    const dot = document.createElement('i');
    dot.style.cssText = `width:8px;height:8px;border-radius:50%;background:${dotColor};box-shadow:0 0 8px ${dotColor};flex-shrink:0`;
    top.append(dot);

    const title = el('b', '', `${d.id} · ${(d.model || 'T100S').replace('DJI ', '')}`);
    title.style.fontSize = '11.5px';
    title.style.color = '#eaf6ff';
    top.append(title);

    if (isLocked) {
      top.append(el('span', 'badge warn', '🔒 B岗驾驶中·锁定'));
    } else if (d.isAged) {
      top.append(el('span', 'badge warn', `老年机 ${d.batteryCycles}/300`));
    } else {
      top.append(el('span', 'badge ' + (bucket === 'red' ? 'bad' : bucket === 'blue' ? 'info' : 'ok'), KIND_STATUS[d.status] || d.status));
    }
    row.append(top);

    const rangeKm = d.rangeKm ?? ((d.battery / 100) * 9).toFixed(1);
    const sub1 = el('div', 'unit-sub');
    sub1.innerHTML = `<span>载重 <b>${d.maxPayloadKg || 50}kg</b></span><span>电量 <b>${Math.round(d.battery)}%</b> · 续航 <b>${rangeKm}km</b></span>`;
    const sub2 = el('div', 'unit-sub');
    sub2.innerHTML = `<span>📍 ${d.locationName || d.homeName || '机巢'}</span><span>🗓 ${d.weeklySlots || '全周'}</span>`;
    row.append(sub1, sub2);

    row.addEventListener('click', () => onPick(d.id));
    box.append(row);
  }
}

export function pickFromPool(id) {
  if (state.selectedDrone === id && state.bCamMode === 'chase') {
    state.selectedDrone = null;
    state.bCamMode = null;
    window.dispatchEvent(new CustomEvent('twin:select', { detail: { id: null } }));
    window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: null } }));
    drawAll();
    return;
  }
  state.selectedDrone = id;
  state.bCamMode = 'chase';
  window.dispatchEvent(new CustomEvent('twin:select', { detail: { id, fly: true } }));
  window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id, mode: 'chase' } }));
  drawAll();
}

export function getActiveBDrone() {
  const snap = state.snapshot || { drones: [] };
  const drones = snap.drones || [];
  return (
    findDrone(state.selectedDrone) ||
    drones.find((d) => d.status === 'awaiting_b') ||
    drones.find((d) => d.status === 'manual') ||
    drones.find((d) => d.status === 'enroute' || d.status === 'returning') ||
    drones.find((d) => d.landed) ||
    drones[0] ||
    null
  );
}

// ---------------- D 平台运营报告刷新 ----------------
export async function refreshReport() {
  try {
    const [p, r] = await Promise.all([
      fetch('/api/settle/pending', { cache: 'no-store' }).then((x) => x.json()),
      fetch('/api/report', { cache: 'no-store' }).then((x) => x.json()),
    ]);
    state.pendingSettle = p.orders || [];
    state.report = r;
  } catch (e) {
    /* ignore */
  }
}
