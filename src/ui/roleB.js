// B 岗：飞手作业与地面指挥操控台（双摇杆手动接管、连续键盘、安检放行弹窗）
import {
  state,
  el,
  fmt,
  KIND_STATUS,
  drawAll,
  findDrone,
  refreshSnapshot,
  sendCmd,
  bindPreflightButton,
  renderPool,
  pickFromPool,
  getActiveBDrone,
} from './panelState.js';

const manualKeys = new Set();
let manualTimer = null;
let lastManualSentAt = 0;
let lastZeroSent = false;

function computeManualVector() {
  const keyVz = (manualKeys.has('KeyW') ? 11 : 0) + (manualKeys.has('KeyS') ? -9 : 0);
  const keyVx = (manualKeys.has('KeyE') ? 9 : 0) + (manualKeys.has('KeyQ') ? -9 : 0);
  const keyYaw = (manualKeys.has('KeyD') || manualKeys.has('ArrowRight') ? 75 : 0) +
    (manualKeys.has('KeyA') || manualKeys.has('ArrowLeft') ? -75 : 0);
  const keyClimb = (manualKeys.has('ArrowUp') ? 5 : 0) + (manualKeys.has('ArrowDown') ? -5 : 0);

  const vz = Math.max(-10, Math.min(12, keyVz + (-state.joyRight.y) * 11));
  const vx = Math.max(-10, Math.min(10, keyVx + state.joyRight.x * 9));
  const yawRate = Math.max(-120, Math.min(120, keyYaw + state.joyLeft.x * 85));
  const climb = Math.max(-6, Math.min(6, keyClimb + (-state.joyLeft.y) * 5.5));
  return {
    vx: Number(vx.toFixed(2)),
    vz: Number(vz.toFixed(2)),
    climb: Number(climb.toFixed(2)),
    yawRate: Number(yawRate.toFixed(1)),
  };
}

function sendManualVectorNow(droneId) {
  if (!droneId || state.manualId !== droneId) return;
  const vec = computeManualVector();
  const isZero = Math.abs(vec.vx) < 0.05 && Math.abs(vec.vz) < 0.05 && Math.abs(vec.climb) < 0.05 && Math.abs(vec.yawRate) < 0.5;
  const now = Date.now();
  if (isZero && lastZeroSent && now - lastManualSentAt < 240) return;
  lastManualSentAt = now;
  lastZeroSent = isZero;
  fetch('/api/drone/manual', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ droneId, ...vec, holder: state.bHolder }),
  }).catch(() => {});
}

async function startManual(droneId) {
  try {
    const r = await fetch('/api/drone/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ droneId, on: true, holder: state.bHolder }),
    });
    const j = await r.json();
    if (!r.ok || j.error) { alert(j.error || '接管受互斥锁保护'); return { ok: false }; }
  } catch (e) {
    return { ok: false, error: '接管失败' };
  }
  state.manualId = droneId;
  state.joyLeft = { x: 0, y: 0 };
  state.joyRight = { x: 0, y: 0 };
  window.__manualFlightActive = true;
  manualKeys.clear();
  lastZeroSent = false;

  const codes = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  const kd = (e) => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (codes.includes(e.code)) {
      const added = !manualKeys.has(e.code);
      manualKeys.add(e.code);
      e.preventDefault();
      if (added) sendManualVectorNow(droneId);
    }
  };
  const ku = (e) => {
    if (manualKeys.delete(e.code)) {
      sendManualVectorNow(droneId);
    }
  };
  window.addEventListener('keydown', kd);
  window.addEventListener('keyup', ku);
  state.manualCleanup = () => {
    window.removeEventListener('keydown', kd);
    window.removeEventListener('keyup', ku);
  };

  clearInterval(manualTimer);
  manualTimer = setInterval(() => sendManualVectorNow(droneId), 75);

  await refreshSnapshot();
  drawAll();
  return { ok: true, note: '已接管，可用屏幕双摇杆或键盘连续飞控' };
}

async function releaseManual() {
  const id = state.manualId;
  clearInterval(manualTimer);
  state.manualCleanup?.();
  state.manualCleanup = null;
  state.manualId = null;
  state.manualJoyDragging = false;
  state.joyLeft = { x: 0, y: 0 };
  state.joyRight = { x: 0, y: 0 };
  window.__manualFlightActive = false;
  manualKeys.clear();
  if (id) {
    try {
      await fetch('/api/drone/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId: id, on: false, holder: state.bHolder }),
      });
    } catch (e) {
      /* ignore */
    }
  }
  await refreshSnapshot();
  drawAll();
}

function makeJoystick(title, subTitle, joyKey, droneId) {
  const col = el('div', 'joy-col');
  const pad = el('div', 'joy-pad');
  const knob = el('div', 'joy-knob');
  pad.append(knob);
  const valEl = el('div', 'joy-val', '0.00 / 0.00');
  const lbl = el('div', 'joy-lbl', title);
  const sub = el('div', 'muted', subTitle);
  sub.style.fontSize = '9.5px';
  col.append(pad, valEl, lbl, sub);

  const updateKnob = (nx, ny) => {
    state[joyKey].x = nx;
    state[joyKey].y = ny;
    const maxR = 34;
    knob.style.transform = `translate(${(nx * maxR).toFixed(1)}px, ${(ny * maxR).toFixed(1)}px)`;
    valEl.textContent = `${nx.toFixed(2)} / ${(-ny).toFixed(2)}`;
  };

  let dragging = false;
  const applyPtr = (e) => {
    const rect = pad.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;
    let dx = e.clientX - cx;
    let dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    updateKnob(dx / maxR, dy / maxR);
    sendManualVectorNow(droneId);
  };

  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    dragging = true;
    state.manualJoyDragging = true;
    pad.setPointerCapture?.(e.pointerId);
    applyPtr(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    applyPtr(e);
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    state.manualJoyDragging = false;
    updateKnob(0, 0);
    sendManualVectorNow(droneId);
  };
  pad.addEventListener('pointerup', endDrag);
  pad.addEventListener('pointercancel', endDrag);
  return col;
}

export function isManualKeysActive() {
  return manualKeys.size > 0;
}

function openBReceipt(droneId) {
  if (state.role !== 'B') document.querySelector('.role-tab[data-role="B"]')?.click();
  if (state.selectedDrone !== droneId) pickFromPool(droneId);
}

// ---------------- 全局待接单提示和 B 岗安检弹窗 ----------------
export function renderGlobalBPopup(fromSnapshot = false) {
  const host = document.getElementById('b-global-popup');
  if (!host) return;
  if (fromSnapshot && Date.now() < state.uiLockUntil) return;
  const list = state.snapshot?.awaitingBOrders || [];
  const activeKeys = new Set(list.map((order) => order.taskId ?? order.id));
  for (const key of state.bPopupMinimized) if (!activeKeys.has(key)) state.bPopupMinimized.delete(key);
  if (!list.length) {
    state.bPopupRenderKey = null;
    host.classList.remove('open');
    host.innerHTML = '';
    return;
  }

  const inB = state.role === 'B';
  const countdown = (order) => order.timedOut ? '超时告警 (>15s)' : `倒计时 ${order.remainSec}s`;
  const renderKey = JSON.stringify([inB, list.map(({ remainSec, ...order }) => order), [...state.bPopupMinimized], [...state.bPreflightRequests]]);
  if (renderKey === state.bPopupRenderKey) {
    const timers = host.querySelectorAll('[data-b-popup-timer]');
    timers.forEach((timer, i) => { timer.textContent = countdown(list[i]); });
    return;
  }
  state.bPopupRenderKey = renderKey;
  host.classList.add('open');
  host.innerHTML = '';

  if (!inB) {
    const banner = el('div', `b-global-card b-global-notice${list.some((order) => order.timedOut) ? ' urgent' : ''}`);
    banner.append(el('b', '', `${list.length} 个架次待 B 岗安检`));
    const open = el('button', 'cmd tiny', '前往 B 岗');
    open.addEventListener('click', () => openBReceipt(list[0].droneId));
    banner.append(open);
    host.append(banner);
    return;
  }

  for (const bo of list) {
    const key = bo.taskId ?? bo.id;
    const card = el('div', 'b-global-card' + (bo.timedOut ? ' urgent' : ''));
    const minimized = state.bPopupMinimized.has(key);
    const srcLabel = bo.source === 'miniapp' ? '小程序' : bo.source === 'd_live' ? 'D岗直播' : '调度指派';
    if (minimized) {
      card.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <b style="color:#ffd27a;font-size:12px">📥 B岗待安检接单：${bo.id} · ${bo.droneId} · <span data-b-popup-timer>${countdown(bo)}</span></b>
          <div style="display:flex;gap:5px">
            <button class="cmd tiny" data-pop-expand="${bo.id}">展开核验</button>
          </div>
        </div>
      `;
      card.querySelector('[data-pop-expand]')?.addEventListener('click', () => {
        state.bPopupMinimized.delete(key);
        renderGlobalBPopup();
      });
      host.append(card);
      continue;
    }

    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:6px">
          <span class="badge warn">${srcLabel}</span>
          <b style="color:#fff;font-size:13px">B岗指令接单 · ${bo.droneId}</b>
        </div>
        <span class="badge ${bo.timedOut ? 'bad' : 'warn'}" data-b-popup-timer>${countdown(bo)}</span>
      </div>
      <div style="font-size:11.5px;color:#dbe7f2;line-height:1.5">
        <div>单号 <b>${bo.id}</b> · ${bo.receiverName} · ${bo.cargoName} <b>${bo.weight_kg} kg</b></div>
        <div style="color:#8fd6ff">航线：${bo.fromName || bo.from_port} → ${bo.toName || bo.to_port}（${bo.routeDistM || 0} m · 预计耗电 ${bo.estBatteryPct || 0}%）</div>
      </div>
      <div class="b-check-grid">
        <div class="b-check-item ${bo.batteryOk ? 'ok' : 'bad'}"><span>电量校验</span><b>${bo.batteryPct}% ${bo.batteryOk ? '✓' : '✗'}</b></div>
        <div class="b-check-item ${bo.healthOk ? 'ok' : 'bad'}"><span>机体健康</span><b>${bo.healthScore}分 ${bo.healthOk ? '✓' : '✗'}</b></div>
        <div class="b-check-item ${bo.windOk ? 'ok' : 'bad'}"><span>实时风速</span><b>${bo.windMps}m/s ${bo.windOk ? '✓' : '✗'}</b></div>
        <div class="b-check-item ${bo.nfzClear ? 'ok' : 'bad'}"><span>禁飞空域</span><b>${bo.nfzClear ? '净空 ✓' : '受限 ✗'}</b></div>
        <div class="b-check-item ${bo.operationOk ? 'ok' : 'bad'}"><span>预约/排班/权限</span><b>${bo.operationOk ? '符合 ✓' : '受限 ✗'}</b></div>
      </div>
      <div style="display:flex;gap:6px;margin-top:6px">
        <button class="ctrl small go" style="flex:1.6" data-pop-pass="${bo.id}">✓ 安检合格 · 接单起飞</button>
        <button class="ctrl small" style="flex:1" data-pop-tob="${bo.droneId}">定位机体</button>
        <button class="ctrl small" style="flex:0.55" data-pop-min="${bo.id}">收起</button>
      </div>
    `;
    const passButton = card.querySelector('[data-pop-pass]');
    if (bo.preflightBlockers?.length) {
      const message = el('div', 'bad small', bo.preflightBlockers.join('、'));
      passButton.parentElement.before(message);
    }
    bindPreflightButton(passButton, bo);
    card.querySelector('[data-pop-tob]')?.addEventListener('click', () => {
      openBReceipt(bo.droneId);
    });
    card.querySelector('[data-pop-min]')?.addEventListener('click', () => {
      state.bPopupMinimized.add(key);
      renderGlobalBPopup();
    });
    host.append(card);
  }
}

export function renderB(left, right) {
  const snap = state.snapshot || { drones: [] };
  const active = getActiveBDrone();
  state.selected = active ? active.id : null;

  // 左：运力池
  left.innerHTML = '';
  renderPool(left, pickFromPool);

  // 右：操控台
  right.innerHTML = '';

  // C 岗推送给 B 岗的待确认装机安检任务卡（置顶高亮）
  for (const bo of snap.awaitingBOrders || []) {
    const card = el('div', 'b-confirm-card ' + (bo.timedOut ? 'urgent' : ''));
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
        <b style="color:#fff;font-size:12px">📥 待安检接单 · ${bo.droneId}</b>
        <span class="badge ${bo.timedOut ? 'bad' : 'warn'}">${bo.timedOut ? '超时告警' : bo.remainSec + 's'}</span>
      </div>
      <div class="muted small" style="margin-bottom:6px">${bo.id} · ${bo.fromName || bo.from_port} → ${bo.toName || bo.to_port} (${bo.weight_kg}kg · 耗电${bo.estBatteryPct || 0}%)</div>
      <div style="font-size:10px;color:#b8f0d0;margin-bottom:6px">电量 ${bo.batteryPct}%${bo.batteryOk ? '✓' : '✗'} · 健康 ${bo.healthScore}${bo.healthOk ? '✓' : '✗'} · 风速 ${bo.windMps}m/s · ${bo.nfzClear ? '空域净空✓' : '禁飞受限✗'}</div>
    `;
    const okBtn = el('button', 'ctrl small go', '✓ 安检合格 · 接单起飞');
    okBtn.style.width = '100%';
    bindPreflightButton(okBtn, bo);
    card.append(okBtn);
    right.append(card);
  }

  const head = el('div', 'panel-head');
  const isFault = active?.status === 'fault' || active?.offRoute;
  head.append(el('h3', 'panel-title', active ? `${active.id} · ${active.model || 'T100S'}` : '操控台'));
  const sysLamp = el('span', 'badge ' + (isFault ? 'bad' : 'ok'), isFault ? '● 异常告警' : '● 系统正常');
  sysLamp.setAttribute('data-b-sys-lamp', '');
  head.append(sysLamp);
  right.append(head);

  if (!active) {
    right.append(el('div', 'muted small', '无可用机体'));
    return;
  }

  // 偏航/越界、载荷故障或自动绕飞醒目告警槽（支持遥测原地刷新）
  const safetySlot = el('div');
  safetySlot.setAttribute('data-b-safety-slot', '');
  renderBSafetySlot(active, safetySlot);
  right.append(safetySlot);

  // 视角切换（第一人称机载仿真视角 + 第三人称追踪，含高亮激活态）
  const view = el('div', 'ctrl-row');
  const fpv = el('button', 'ctrl small' + (state.bCamMode === 'fpv' ? ' on' : ''), 'FPV 机载第一视角');
  fpv.addEventListener('click', () => {
    state.bCamMode = 'fpv';
    window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: active.id, mode: 'fpv' } }));
    drawAll();
  });
  const chase = el('button', 'ctrl small' + (state.bCamMode === 'chase' ? ' on' : ''), '第三人称追踪');
  chase.addEventListener('click', () => {
    state.bCamMode = 'chase';
    window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: active.id, mode: 'chase' } }));
    drawAll();
  });
  view.append(fpv, chase);
  if (state.bCamMode) {
    const free = el('button', 'ctrl small', '自由视角');
    free.style.flex = '0.7';
    free.addEventListener('click', () => {
      state.bCamMode = null;
      window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: null } }));
      drawAll();
    });
    view.append(free);
  }
  right.append(view);

  // 手动接管（带硬互斥锁 + 虚拟双摇杆）
  const manual = el('div', 'ctrl-row');
  if (state.manualId === active.id) {
    const rel = el('button', 'ctrl small warn', `交还控制权 (${state.bHolder})`);
    rel.addEventListener('click', () => releaseManual());
    manual.append(rel);
    right.append(manual);

    const joyBox = el('div', 'joy-wrap');
    joyBox.append(
      makeJoystick('左摇杆 · 升降 / 偏航', '上下升降 · 左右转头', 'joyLeft', active.id),
      makeJoystick('右摇杆 · 俯仰 / 横移', '前后飞 · 左右侧移', 'joyRight', active.id)
    );
    right.append(joyBox);
    const keyHint = el('div', 'key-hint');
    keyHint.innerHTML = '键盘：<b>W/S</b> 前进后退 · <b>A/D</b> 偏航 · <b>Q/E</b> 横移 · <b>↑↓</b> 升降 · 松杆平稳悬停';
    right.append(keyHint);
  } else {
    const take = el('button', 'ctrl small', active.manualHolder ? `🔒 互斥锁定 (${active.manualHolder})` : '接管物理驾驶权（双摇杆）');
    take.addEventListener('click', () => startManual(active.id));
    manual.append(take);
    right.append(manual);
  }

  // 全量飞行参数 + 载荷/设备状态
  right.append(el('h3', 'panel-title', '机载遥测与载荷状态'));
  for (const [key, label, val, bad] of getBTelemetryRows(active)) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', label));
    const b = el('b', bad ? 'v bad' : 'v', String(val));
    b.dataset.bTel = key;
    row.append(b);
    right.append(row);
  }

  // A 岗成本优化与电池损耗维保建议回流
  const advList = (state.bMaintAdvice || []).filter((x) => x.droneId === active.id);
  if (advList.length || (state.bMaintAdvice || []).length) {
    right.append(el('h3', 'panel-title', 'A 岗维保预警清单'));
    const showList = advList.length ? advList : (state.bMaintAdvice || []).slice(0, 2);
    for (const adv of showList) {
      const card = el('div', 'alert-card ' + (adv.level === 'critical' ? 'critical' : 'warn'));
      card.innerHTML = `<b>🔧 ${adv.droneId} · ${adv.cycles}/${adv.maxCycles}次</b><span>${adv.advice}</span>`;
      right.append(card);
    }
  }
}

function getBTelemetryRows(active) {
  const spdMps = Number(active.speedMps || 0);
  const spdKmh = (spdMps * 3.6).toFixed(1);
  const vz = Number(active.vz || 0);
  const rangeKm = active.rangeKm ?? ((active.battery / 100) * 9).toFixed(1);
  const hdg = String(Math.round(active.heading || 0)).padStart(3, '0');
  const routeTxt = active.fromId && active.toId ? `${active.fromId} → ${active.toId}` : (active.manual ? '自由巡检空域' : '—');
  return [
    ['status', '连通性 / 状态', `${active.status === 'fault' ? '异常离线' : '在线'} · ${KIND_STATUS[active.status] || active.status}${active.manualHolder ? ` (${active.manualHolder})` : ''}`, active.status === 'fault'],
    ['battery', '动力电池电量', `${Number(active.battery).toFixed(1)}% · 续航 ${rangeKm} km`, active.battery < 30],
    ['speed', '水平 / 垂直速率', `${spdKmh} km/h (${spdMps.toFixed(1)} m/s) · 升降 ${vz >= 0 ? '+' : ''}${vz.toFixed(1)} m/s`, false],
    ['alt', '相对高度 / 航向', `${Number(active.alt || 0).toFixed(1)} m · ${hdg}°`, false],
    ['dist', '站距 / 累计航程', `${active.stationDistM || 0} m / ${active.cumDistM || 0} m`, false],
    ['coord', '当前经纬度', `${Number(active.lon).toFixed(6)}, ${Number(active.lat).toFixed(6)}`, false],
    ['payload', '货物挂载状态', active.payloadLoaded ? '已挂载 (带载)' : '空载待装', false],
    ['hatch', '舱门 / 吊钩锁', active.hatchLocked ? '🔒 已锁定' : '🔓 解锁放货', !active.hatchLocked],
    ['route', '任务航段', routeTxt, false],
  ];
}

function renderBSafetySlot(active, slot) {
  if (!slot || !active) return;
  const wpLen = active.routeWaypoints?.length || 0;
  const sig = `${active.id}|${!!active.offRoute}|${active.nfzZoneName || ''}|${active.status}|${active.hatchLocked !== false}|${!!active.detourActive}|${wpLen}`;
  if (slot.dataset.sig === sig) return;
  slot.dataset.sig = sig;
  slot.innerHTML = '';

  if (active.offRoute || active.status === 'fault' || !active.hatchLocked) {
    const warn = el('div', 'alert-card critical');
    const title = active.offRoute
      ? `⚠ 禁飞区入侵告警：${active.nfzZoneName ? `已进入「${active.nfzZoneName}」` : '偏航/进入禁飞空域'}`
      : active.status === 'fault'
      ? '⚠ 安全告警：动力系统异常故障'
      : '⚠ 安全告警：舱门机构未锁止';
    const detail = active.offRoute
      ? '手动飞行已触发禁飞区越界告警，请立即操纵驶离或触发自动返航'
      : '请立即触发自动返航或定点降落检查';
    warn.append(el('b', null, title), el('span', null, detail));
    slot.append(warn);
  } else if (active.detourActive) {
    const okNote = el('div', 'alert-card');
    okNote.append(
      el('b', null, '🛡 自动绕飞禁飞区激活中'),
      el('span', null, `已为 ${active.id} 生成 ${wpLen || 3} 点避让航线`)
    );
    slot.append(okNote);
  }
}

export function updateBTelemetryInPlace(right, left) {
  const active = getActiveBDrone();
  if (!active) return false;
  const isFault = active.status === 'fault' || active.offRoute;
  const sysLamp = right.querySelector('[data-b-sys-lamp]');
  if (sysLamp) {
    sysLamp.className = 'badge ' + (isFault ? 'bad' : 'ok');
    const lampText = isFault ? '● 异常告警' : '● 系统正常';
    if (sysLamp.textContent !== lampText) sysLamp.textContent = lampText;
  }
  renderBSafetySlot(active, right.querySelector('[data-b-safety-slot]'));
  const rows = getBTelemetryRows(active);
  let updated = 0;
  for (const [key, , val, bad] of rows) {
    const node = right.querySelector(`[data-b-tel="${key}"]`);
    if (!node) continue;
    if (node.textContent !== String(val)) node.textContent = String(val);
    node.className = bad ? 'v bad' : 'v';
    updated++;
  }
  if (left && !state.manualJoyDragging) {
    const lScroll = left.scrollTop;
    left.innerHTML = '';
    renderPool(left, pickFromPool);
    left.scrollTop = lScroll;
  }
  return updated > 0;
}

