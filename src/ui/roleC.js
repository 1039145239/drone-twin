// C 岗：智能调度撮合中心（订单确认、五门禁评分卡、异常处置与派单）
import {
  state,
  el,
  fmt,
  drawAll,
  refreshOrders,
  refreshSnapshot,
  findDrone,
  renderDroneCard,
  renderPool,
  pickFromPool,
  bindPreflightButton,
  setRefreshOpenMatchHook,
} from './panelState.js';

// ---------------- C 调度撮合 ----------------
export function clearOrderMatch() {
  clearInterval(state.gateAnimTimer);
  state.gateAnimTimer = null;
  state.pending = null;
}

function startGateLightAnim(pendingData) {
  clearOrderMatch();
  state.pending = pendingData;
  state.gateAnimStep = 1;
  state.gateAnimTimer = setInterval(() => {
    state.gateAnimStep++;
    if (state.gateAnimStep >= 5) {
      state.gateAnimStep = 5;
      clearInterval(state.gateAnimTimer);
      state.gateAnimTimer = null;
    }
    drawAll();
  }, 150);
}

async function openOrderMatch(url, options) {
  try {
    const r = await fetch(url, options);
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || '撮合请求失败');
    startGateLightAnim(data);
    drawAll();
  } catch (e) {
    alert(e.message || '撮合请求失败');
  }
  await refreshOrders();
  await refreshSnapshot();
  drawAll();
}

export async function refreshOpenMatch() {
  const preview = state.pending;
  if (!preview) return;
  try {
    const res = await fetch(orderScoreUrl(preview.order.id), { cache: 'no-store' });
    const updated = res.ok ? await res.json() : null;
    if (state.pending !== preview) return;
    if (updated) state.pending = updated;
    else clearOrderMatch();
  } catch {
    if (state.pending === preview) clearOrderMatch();
  }
  if (state.role === 'C') drawAll();
}

function orderScoreUrl(orderId) {
  return '/api/orders/score?' + new URLSearchParams({ orderId, mode: state.cDispatchMode });
}

async function sendDispatchAction(url, orderId, values) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, ...values }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '派单失败');
    if (state.pending?.order.id === orderId) clearOrderMatch();
    const count = data.queuedCount ?? 0;
    if (data.taskId) {
      const stage = data.mode === 'confirm_b' ? '等待 B 岗安检' : '按指令自动飞行';
      state.cDispatchNotice = `${orderId} 已派给 ${data.drone}，${stage}${count ? `。同组另有 ${count} 个架次已入队` : ''}`;
    } else {
      const stage = data.mode === 'confirm_b' ? '等待派给 B 岗' : '等待自动派单';
      state.cDispatchNotice = `${orderId} · ${count} 架次已入队，${stage}${data.waitingReason ? `。${data.waitingReason}` : ''}`;
    }
  } catch (e) {
    alert(e.message || '派单失败');
  }
  await refreshOrders();
  await refreshSnapshot();
  drawAll();
}

function releaseOrder(orderId) {
  return sendDispatchAction('/api/orders/release', orderId, { mode: state.cDispatchMode });
}

async function newOrder() {
  const orderId = state.pending?.order.id;
  if (orderId) await releaseOrder(orderId);
  return openOrderMatch('/api/orders/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hold: true }),
  });
}

async function dispatchTo(droneId) {
  if (!state.pending) return;
  await sendDispatchAction('/api/orders/dispatch', state.pending.order.id, { droneId, mode: state.cDispatchMode });
}

async function resolveConflict(a, b, action) {
  try {
    await fetch('/api/conflict/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a, b, action }),
    });
  } catch (e) {
    console.warn('resolve fail', e);
  }
}

setRefreshOpenMatchHook(refreshOpenMatch);

export function renderC(left, right) {
  const snap = state.snapshot || { drones: [] };
  const memOrders = snap.orders || [];
  const orderRows = [...memOrders, ...state.orders];
  const cancelledIds = new Set(orderRows.filter((order) => order?.status === 'cancelled').map((order) => order.id));
  const previewId = state.pending?.order.id;
  const previewRow = previewId && orderRows.find((order) => order?.id === previewId);
  if (cancelledIds.has(previewId) || (previewRow && previewRow.status !== 'pending')) clearOrderMatch();
  const autoConfirm = snap.autoConfirmOrders !== undefined ? !!snap.autoConfirmOrders : true;
  if (snap.defaultDispatchMode && !state._cModeUserSet) {
    state.cDispatchMode = snap.defaultDispatchMode;
  }

  left.innerHTML = '';
  renderPool(left, pickFromPool);

  right.innerHTML = '';
  if (state.selectedDrone) {
    const box = el('div', 'sel-box');
    if (renderDroneCard(box, 'C')) right.append(box);
  }

  // 订单确认闸门 + 派单执行模式双开关
  right.append(el('h3', 'panel-title', '订单确认与派单模式'));
  const confirmSeg = el('div', 'seg-row');
  for (const [val, lbl] of [[true, '✓ 自动确认+撮合'], [false, '✋ 手动确认订单']]) {
    const b = el('button', autoConfirm === val ? 'on' : '', lbl);
    b.addEventListener('click', async () => {
      await fetch('/api/orders/confirm-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoConfirm: val }),
      });
      await refreshSnapshot();
      drawAll();
    });
    confirmSeg.append(b);
  }
  right.append(confirmSeg);

  const modeSeg = el('div', 'seg-row');
  for (const [m, lbl] of [['auto', '模式一 · 自动飞行'], ['confirm_b', '模式二 · 派给B岗']]) {
    const b = el('button', state.cDispatchMode === m ? 'on' : '', lbl);
    b.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/orders/confirm-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultDispatchMode: m }),
        });
        const result = await res.json();
        if (!res.ok || !result.ok) throw new Error(result.error || '派单模式切换失败');
        state._cModeUserSet = true;
        state.cDispatchMode = result.defaultDispatchMode;
        state.cDispatchNotice = '';
        await refreshOpenMatch();
      } catch (error) {
        alert(error.message || '派单模式切换失败');
      }
      drawAll();
    });
    modeSeg.append(b);
  }
  right.append(modeSeg);
  if (state.cDispatchNotice) {
    const notice = el('div', 'muted small', state.cDispatchNotice);
    notice.setAttribute('role', 'status');
    right.append(notice);
  }

  if (state.pending) {
    const box = el('div', 'match-box');
    box.style.marginTop = '4px';
    box.style.marginBottom = '10px';
    box.style.padding = '8px 10px';
    box.style.background = 'rgba(18, 36, 56, 0.78)';
    box.style.border = '1px solid rgba(40, 215, 255, 0.45)';
    box.style.borderRadius = '8px';
    const mh = el('div', 'panel-head');
    mh.append(el('div', 'match-title', `五约束亮灯撮合 · ${state.pending.order.from_port}→${state.pending.order.to_port} (${state.pending.order.weight_kg}kg)`));
    const clsBtn = el('button', 'cmd tiny', state.cDispatchMode === 'confirm_b' ? '收起并派给 B 岗' : '收起并自动派');
    clsBtn.addEventListener('click', () => {
      const orderId = state.pending?.order.id;
      clearOrderMatch();
      drawAll();
      if (orderId) releaseOrder(orderId);
    });
    mh.append(clsBtn);
    box.append(mh);

    // 五道闸逐行亮灯动画
    const cands = state.pending.candidates || [];
    const step = state.gateAnimStep || 5;
    const gateDefs = [
      ['radius', '① 作业半径'],
      ['payload', '② 机型载荷'],
      ['battery', '③ 电池电量'],
      ['schedule', '④ 预约/排班/空域/服务'],
      ['cost', '⑤ 综合成本与毛利'],
    ];
    const gateList = el('div', 'gate-list');
    gateDefs.forEach(([gKey, gLabel], idx) => {
      const lit = idx + 1 <= step;
      const passCnt = cands.filter((c) => c.gates?.[gKey]?.ok).length;
      const topCand = cands[0];
      const detail = lit
        ? `${passCnt}/${cands.length} 架达标` + (topCand?.gates?.[gKey]?.detail ? ` · ${topCand.gates[gKey].detail}` : '')
        : '校核中...';
      const item = el('div', 'gate-item');
      const lamp = el('span', 'gate-lamp ' + (!lit ? 'wait' : passCnt > 0 ? 'pass' : 'fail'));
      const txt = el('span', '', `${gLabel}：${detail}`);
      txt.style.color = lit ? (passCnt > 0 ? '#cfe6ff' : '#ff9ca6') : '#8fb6cf';
      item.append(lamp, txt);
      gateList.append(item);
    });
    box.append(gateList);

    if (step >= 5) {
      const eligible = cands.filter((candidate) => !candidate.reject).length;
      const result = eligible ? `${eligible} 架设备通过全部五项约束` : '当前没有设备同时通过五项约束';
      box.append(el('div', eligible ? 'muted small' : 'bad small', result));
      for (const c of cands.slice(0, 6)) {
        const row = el('div', 'match-row' + (c.reject ? ' rejected' : ''));
        const idTag = el('span', 'm-id', c.drone);
        const agedTag = c.is_aged ? ' [老年机降权]' : '';
        row.append(idTag);
        row.append(el('span', 'm-meta', c.reject ? c.reject : `${c.dist_m}m · ${c.battery}% · 成本¥${c.unit_cost}/利¥${c.est_margin}${agedTag}`));
        row.append(el('b', 'm-score', c.reject ? '—' : c.score.toFixed(3)));
        if (!c.reject) {
          const go = el('button', 'cmd tiny', state.cDispatchMode === 'confirm_b' ? '派给 B 岗' : '派它');
          go.addEventListener('click', () => dispatchTo(c.drone));
          row.append(go);
        }
        box.append(row);
      }
    }
    right.append(box);
  }

  // 双源订单池 + D岗直播快捷接单
  const head = el('div', 'panel-head');
  head.append(el('h3', 'panel-title', '双源订单池'));
  const btnGroup = el('div', '');
  btnGroup.style.display = 'flex';
  btnGroup.style.gap = '4px';
  const liveBtn = el('button', 'cmd tiny warn', state.cLiveFormOpen ? '收起直播单' : '+ D岗直播单');
  liveBtn.addEventListener('click', () => {
    state.cLiveFormOpen = !state.cLiveFormOpen;
    if (state.cLiveFormOpen) state.animateMiniForm = true;
    drawAll();
  });
  const btn = el('button', 'cmd tiny', '+ 新建撮合');
  btn.addEventListener('click', newOrder);
  btnGroup.append(liveBtn, btn);
  head.append(btnGroup);
  right.append(head);

  if (state.cLiveFormOpen) {
    const form = el('div', 'mini-form' + (state.animateMiniForm ? ' anim-in' : ''));
    state.animateMiniForm = false;
    const portsList = state.ports.length
      ? state.ports
      : [{ id: 'P04', name: '彭城坝·主枢纽' }, { id: 'P03', name: '蔬菜大棚' }, { id: 'P06', name: '柑橘基地' }, { id: 'P01', name: '砂石码头' }];
    const optsHtml = portsList.map((p) => `<option value="${p.id}">${p.id} · ${p.name}</option>`).join('');
    form.innerHTML = `
      <div style="font-size:11px;color:#7fd4f5;font-weight:600;margin-bottom:6px">📺 D 岗直播间快速录单</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px">
        <label class="muted" style="font-size:10px">起点<select id="lf-from">${optsHtml}</select></label>
        <label class="muted" style="font-size:10px">终点<select id="lf-to">${optsHtml}</select></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px">
        <label class="muted" style="font-size:10px">收货人<input id="lf-name" value="直播客户·张先生" /></label>
        <label class="muted" style="font-size:10px">脱敏电话<input id="lf-phone" value="138****5190" /></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px">
        <label class="muted" style="font-size:10px">货物品类<input id="lf-cargo" value="青花椒/柑橘" /></label>
        <label class="muted" style="font-size:10px">重量(kg)<input id="lf-kg" type="number" value="24" min="1" max="95" /></label>
      </div>
      <button class="ctrl small go" id="lf-submit" style="width:100%">确认提交 D岗直播订单</button>
    `;
    const fromSel = form.querySelector('#lf-from');
    const toSel = form.querySelector('#lf-to');
    if (fromSel && toSel && toSel.options.length > 1) toSel.selectedIndex = 1;
    form.querySelector('#lf-submit')?.addEventListener('click', async () => {
      const payload = {
        source: 'd_live',
        hold: false,
        from_port: fromSel.value,
        to_port: toSel.value,
        receiverName: form.querySelector('#lf-name').value,
        receiverPhone: form.querySelector('#lf-phone').value,
        cargoName: form.querySelector('#lf-cargo').value,
        weight_kg: Number(form.querySelector('#lf-kg').value) || 20,
      };
      await fetch('/api/orders/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.cLiveFormOpen = false;
      await refreshOrders();
      await refreshSnapshot();
      drawAll();
    });
    right.append(form);
  }

  const merged = [];
  const seenIds = new Set();
  for (const o of orderRows) {
    if (!o || cancelledIds.has(o.id) || seenIds.has(o.id)) continue;
    seenIds.add(o.id);
    merged.push(o);
  }
  if (!merged.length) {
    right.append(el('div', 'muted small', '当前暂无订单，可通过小程序下单、D岗直播录单或点击「+ 新建撮合」。'));
  }
  for (const o of merged.slice(0, 6)) {
    const mem = memOrders.find((x) => x.id === o.id) || o;
    const st = mem.status || o.status;
    let ex = {};
    try { ex = o.extra ? (typeof o.extra === 'string' ? JSON.parse(o.extra) : o.extra) : {}; } catch {}
    const svc = ex.serviceType === 'spray' ? '打药' : ex.serviceType === 'spread' ? '撒肥' : '吊运';
    const src = ex.source === 'miniapp' ? '小程序' : ex.source === 'd_live' ? 'D岗直播' : '调度';
    const srcCls = ex.source === 'miniapp' ? 'info' : ex.source === 'd_live' ? 'warn' : 'ok';
    const receiver = ex.farmerName || ex.receiverName || '彭城坝农户';
    const phone = ex.farmerPhone || '180****6521';
    const cargo = ex.cargoName || ex.material || ex.crop || svc;
    const scaleTxt = ex.acreage ? `${ex.acreage}亩` : `${o.weight_kg}kg`;
    const plotTxt = ex.plotName || mem.toName || o.toName || o.to_port;
    const fromTxt = mem.fromName || o.fromName || o.from_port;
    const chainTxt = mem.taskChainStage || o.taskChainStage || (st === 'delivered' ? '已回单' : st === 'in_flight' ? '作业中' : st === 'awaiting_b' ? '已派单（待B确认）' : st === 'assigned' ? '已派单' : '待撮合');
    const isUnconfirmed = st === 'pending' && (mem.confirmStatus === 'unconfirmed' || o.confirmStatus === 'unconfirmed');

    // 多机协同拆单架次
    const groupSibs = ex.splitGroupId
      ? merged.filter((m) => m.extra?.splitGroupId === ex.splitGroupId)
      : [o];
    const activeDronesForOrder = (snap.drones || []).filter((d) =>
      groupSibs.some((s) => s.id === d.orderId)
    );

    const card = el('div', 'order-card');
    card.title = '点击定位地图锚点 / 跟随执飞无人机';

    const topLine = el('div', '');
    topLine.style.display = 'flex';
    topLine.style.alignItems = 'center';
    topLine.style.gap = '5px';
    topLine.append(el('span', 'badge ' + srcCls, src));
    topLine.append(el('b', '', o.id));
    const stCls = st === 'delivered' ? 'ok' : isUnconfirmed || st === 'awaiting_b' || st === 'land_transfer' ? 'warn' : 'info';
    const badgeSt = el('span', 'badge ' + stCls, isUnconfirmed ? '待人工确认' : chainTxt);
    badgeSt.style.marginLeft = 'auto';
    topLine.append(badgeSt);
    card.append(topLine);

    const detailLine = el('div', 'muted', `${receiver} (${phone}) · ${cargo} ${scaleTxt}`);
    detailLine.style.fontSize = '10px';
    detailLine.style.marginTop = '3px';
    card.append(detailLine);

    const routeLine = el('div', '', `起运: ${fromTxt} → 目的: ${plotTxt}`);
    routeLine.style.fontSize = '10.5px';
    routeLine.style.color = '#cfe6ff';
    routeLine.style.marginTop = '2px';
    card.append(routeLine);
    if (ex.schedule && ex.schedule !== '立即出发') {
      card.append(el('div', 'muted small', `预约 ${ex.schedule}`));
    }

    if (activeDronesForOrder.length > 1) {
      const swRow = el('div', '');
      swRow.style.display = 'flex';
      swRow.style.gap = '4px';
      swRow.style.marginTop = '4px';
      activeDronesForOrder.forEach((dr, idx) => {
        const sb = el('button', 'cmd tiny' + (state.selectedDrone === dr.id ? ' on' : ''), `架次${idx + 1}:${dr.id}`);
        sb.addEventListener('click', (ev) => {
          ev.stopPropagation();
          pickFromPool(dr.id);
        });
        swRow.append(sb);
      });
      card.append(swRow);
    }

    if (st === 'pending') {
      const actRow = el('div', '');
      actRow.style.display = 'flex';
      actRow.style.gap = '5px';
      actRow.style.marginTop = '5px';
      actRow.style.flexWrap = 'wrap';
      const bToB = el('button', 'cmd tiny warn', '直接派给 B 岗');
      bToB.addEventListener('click', (ev) => {
        ev.stopPropagation();
        sendDispatchAction('/api/orders/confirm', o.id, { action: 'to_b' });
      });
      if (isUnconfirmed) {
        const bMatch = el('button', 'cmd tiny', '确认并撮合');
        bMatch.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openOrderMatch('/api/orders/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: o.id, action: 'match', mode: state.cDispatchMode }),
          });
        });
        actRow.append(bMatch, bToB);
      } else {
        const bScore = el('button', 'cmd tiny', '五约束亮灯撮合');
        bScore.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openOrderMatch(orderScoreUrl(o.id), { cache: 'no-store' });
        });
        actRow.append(bScore, bToB);
        if (state.cDispatchMode === 'auto') {
          const bRel = el('button', 'cmd tiny', '进入自动派单');
          bRel.addEventListener('click', (ev) => {
            ev.stopPropagation();
            releaseOrder(o.id);
          });
          actRow.append(bRel);
        }
      }
      card.append(actRow);
    }

    card.addEventListener('click', () => {
      const dr = activeDronesForOrder[0] || (snap.drones || []).find((d) => d.orderId === o.id);
      if (dr) pickFromPool(dr.id);
      else window.dispatchEvent(new CustomEvent('twin:fly-port', { detail: { portId: o.to_port || o.from_port } }));
    });
    right.append(card);
  }

  // B岗确认倒计时状态提示（允许C岗一键转自动飞行）
  for (const bo of snap.awaitingBOrders || []) {
    const card = el('div', 'b-confirm-card ' + (bo.timedOut ? 'urgent' : ''));
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
        <b style="color:#ffd18a;font-size:11.5px">${bo.id} · 已派单（待 ${bo.droneId} B岗确认）</b>
        <span class="badge ${bo.timedOut ? 'bad' : 'warn'}">${bo.timedOut ? '超时告警!' : bo.remainSec + 's'}</span>
      </div>
      <div class="muted" style="font-size:10px;margin-bottom:6px">${bo.fromName || bo.from_port} → ${bo.toName || bo.to_port} · 若B岗未响应可接管为自动飞</div>
    `;
    const sw = el('button', 'cmd tiny', '改为立即自动起飞');
    bindPreflightButton(sw, bo, 'C');
    card.append(sw);
    right.append(card);
  }

  // 三大异常应急处置联动区
  right.append(el('h3', 'panel-title', '异常应急处置与演练'));
  const emRow = el('div', 'ctrl-row');
  const bFault = el('button', 'ctrl small warn', '故障3s补派');
  bFault.addEventListener('click', async () => {
    await fetch('/api/demo/fault', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await refreshSnapshot(); drawAll();
  });
  const bSplit = el('button', 'ctrl small', '80kg拆单合运');
  bSplit.addEventListener('click', async () => {
    await fetch('/api/orders/split-demo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ totalKg: 80 }) });
    await refreshOrders(); await refreshSnapshot(); drawAll();
  });
  emRow.append(bFault, bSplit);
  right.append(emRow);

  const isMelt = !!snap.weatherMeltdown?.active;
  const bWeather = el('button', 'ctrl small ' + (isMelt ? 'go' : 'danger'), isMelt ? '✓ 解除气象熔断 · 恢复通航' : '⛈ 注入大风预警 · 全场气象熔断');
  bWeather.style.width = '100%';
  bWeather.style.marginBottom = '8px';
  bWeather.addEventListener('click', async () => {
    await fetch('/api/weather/meltdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: !isMelt }) });
    await refreshOrders(); await refreshSnapshot(); drawAll();
  });
  right.append(bWeather);

  if (isMelt && snap.weatherMeltdown.landBatches?.length) {
    for (const lb of snap.weatherMeltdown.landBatches) {
      const box = el('div', 'alert-card warn');
      const pct = lb.total ? Math.round((lb.done / lb.total) * 100) : 100;
      box.innerHTML = `
        <b>🚚 改道转陆运 · ${lb.batchNo}</b>
        <span>进度 ${lb.done}/${lb.total} 单 · 预估发运清零倒计时 ${lb.remainSec}s</span>
        <div class="pbar"><i style="width:${pct}%"></i></div>
      `;
      right.append(box);
    }
  }

  // 弃单（需人工改派）
  const aborted = memOrders.filter((o) => o.aborted && !cancelledIds.has(o.id));
  if (aborted.length) {
    right.append(el('h3', 'panel-title', `低电弃单 · ${aborted.length}`));
    for (const o of aborted) {
      const row = el('div', 'match-row rejected');
      row.append(el('span', 'm-id', o.id));
      row.append(el('span', 'm-meta', `${o.from_port} → ${o.to_port} · ${o.reason || '放弃'}`));
      const go = el('button', 'cmd tiny', '改派');
      go.addEventListener('click', async () => {
        await fetch('/api/orders/redispatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: o.id }) }).catch(() => {});
        await refreshSnapshot(); drawAll();
      });
      row.append(go);
      right.append(row);
    }
  }

  // 冲突与双屏实时告警流
  const conflicts = snap.conflicts || [];
  const warnHead = el('div', 'panel-head');
  warnHead.append(el('h3', 'panel-title', `实时告警${conflicts.length ? ' · 冲突 ' + conflicts.length : ''}`));
  const inj = el('button', 'cmd tiny', '注冲突');
  inj.addEventListener('click', async () => { await fetch('/api/demo/conflict', { method: 'POST' }).catch(() => {}); });
  warnHead.append(inj);
  const injAbort = el('button', 'cmd tiny', '低电弃单');
  injAbort.addEventListener('click', async () => { await fetch('/api/demo/abort', { method: 'POST' }).catch(() => {}); await refreshSnapshot(); drawAll(); });
  warnHead.append(injAbort);
  right.append(warnHead);

  for (const c of conflicts) {
    const row = el('div', 'match-row');
    row.append(el('span', 'm-id', c.a));
    row.append(el('span', 'm-meta', `↔ ${c.b} 水平${c.dist}m 高差${c.dv}m`));
    const go = el('button', 'cmd tiny', '降高分离');
    go.addEventListener('click', async () => { await resolveConflict(c.a, c.b, 'descend'); await refreshSnapshot(); drawAll(); });
    row.append(go);
    right.append(row);
  }

  for (const a of (snap.alerts || []).slice(0, 3)) {
    const ac = el('div', 'alert-card ' + (a.level || 'info'));
    ac.innerHTML = `<b>${a.title}</b><span>${a.detail || ''}</span>`;
    right.append(ac);
  }
}
