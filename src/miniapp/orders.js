// 小程序预约下单、实时统一计价、支付与订单列表渲染
import { logicalRouteKm, estimateOrderPricing } from '../../shared/pricing.mjs';
import { escHtml, state, CROPS_BY_SVC, PRESETS, $, $$, toast, api, requireLogin, switchTab, hooks } from './state.js';
import { isDroneStillEnroute, undeliveredSortieSet, openTrackView } from './trackMap.js';
import { syncCreditCapability, loadMe, openCertModal } from './auth.js';

export function calcEstimate() {
  const f = state.form;
  const ports = state.home?.vertiports || [];
  const p1 = ports.find((p) => p.id === f.fromPort);
  const p2 = ports.find((p) => p.id === f.toPort);
  const km = logicalRouteKm(p1, p2);
  const pricing = estimateOrderPricing({
    serviceType: f.serviceType,
    weightKg: f.weightKg,
    acreage: f.acreage,
    km,
    priority: f.priority,
  });
  $('#estPrice').textContent = '¥' + pricing.roundedTotal;
  $('#estDesc').textContent = pricing.desc;
}

function renderCropPills() {
  const list = CROPS_BY_SVC[state.form.serviceType] || CROPS_BY_SVC.lift;
  if (!list.includes(state.form.crop)) state.form.crop = list[0];
  $('#cropPills').innerHTML = list
    .map((c) => `<button class="choice-pill ${state.form.crop === c ? 'active' : ''}" data-crop="${c}">${c}</button>`)
    .join('');
  $$('#cropPills .choice-pill').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.form.crop = btn.dataset.crop;
      renderCropPills();
    })
  );
}

function syncFormUI() {
  const svc = state.form.serviceType;
  $$('#serviceTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.svc === svc));
  const isLift = svc === 'lift';
  const isDownlink = svc === 'downlink';
  const isPointToPoint = isLift || isDownlink;
  if (isDownlink) {
    state.form.weightKg = Math.max(1, Math.min(15, state.form.weightKg > 15 ? 5 : state.form.weightKg));
  } else if (isLift) {
    state.form.weightKg = Math.max(5, Math.min(95, state.form.weightKg));
  }
  const noticeEl = $('#downlinkNotice');
  if (noticeEl) noticeEl.style.display = isDownlink ? 'block' : 'none';
  $('#rowFromPort').style.display = isPointToPoint ? 'flex' : 'none';
  $('#lblFrom').textContent = isDownlink ? '发件站点（镇区/顺路回程起点）' : '起运位置（起降点）';
  $('#lblTo').textContent = isDownlink ? '村落收件点（顺路下行送达）' : isLift ? '送达地点' : '作业村落 / 就近起降点';
  $('#rowPlotName').style.display = isPointToPoint ? 'none' : 'flex';
  $('#rowWeight').style.display = isPointToPoint ? 'flex' : 'none';
  const lblWeight = $('#lblWeight');
  if (lblWeight) {
    lblWeight.textContent = isDownlink ? '普通包裹重量（kg，顺路搭载上限 15kg）' : '吊运货物重量（kg，T100S 最大 95kg）';
  }
  $('#rowAcreage').style.display = isPointToPoint ? 'none' : 'flex';
  $('#lblCrop').textContent = isDownlink
    ? '农村生活与农资包裹（正相关清单）'
    : isLift
      ? '吊运货物类型（农林牧渔正相关清单）'
      : svc === 'spray'
        ? '作物与防虫对象'
        : svc === 'patrol'
          ? '植保巡田监测项'
          : '肥料 / 播撒物';
  $('#valWeight').textContent = state.form.weightKg + ' kg';
  $('#valAcre').textContent = state.form.acreage + ' 亩';
  const urgentBtn = document.querySelector('#prioPills .choice-pill[data-val="urgent"]');
  if (urgentBtn) {
    urgentBtn.textContent = isDownlink ? '加急优先 (+¥15)' : '加急优先 (+¥25)';
  }
  $('#inpFromPort').value = state.form.fromPort;
  $('#inpToPort').value = state.form.toPort;
  $('#inpPlotName').value = state.form.plotName;
  renderCropPills();
  calcEstimate();
}



export function openOrderSheet(svc, preset = null) {
  requireLogin(async () => {
    if (state.user?.certStatus !== 'approved') {
      await loadMe(true);
    }
    if (state.user?.certStatus !== 'approved') {
      const msg = state.user?.certStatus === 'pending'
        ? '实名认证正在 A/B 岗审核中，通过后即可下单'
        : state.user?.certStatus === 'rejected'
        ? '实名认证未通过，请重新提交审核后再下单'
        : '未完成实名认证不能下单，请先提交实名信息';
      toast(msg);
      openCertModal();
      return;
    }
    state.form.serviceType = svc || 'lift';
    if (preset) {
      Object.assign(state.form, preset);
    } else if (state.form.serviceType === 'lift') {
      state.form.plotName = '';
    }
    if (state.form.serviceType === 'lift' || state.form.serviceType === 'downlink') {
      state.form.plotName = '';
      if (state.form.serviceType === 'downlink' && !preset) {
        state.form.fromPort = 'P04';
        state.form.weightKg = 5;
      }
      if (state.form.fromPort === state.form.toPort) {
        state.form.toPort = state.home?.vertiports?.find((p) => p.id !== state.form.fromPort)?.id || 'P05';
      }
    }
    syncCreditCapability();
    syncFormUI();
    $('#orderSheet').classList.add('open');
  });
}



function bindChoiceGroup(selector, key) {
  $$(selector + ' .choice-pill').forEach((b) =>
    b.addEventListener('click', () => {
      if (key === 'payMode' && b.dataset.val === 'credit' && !state.user?.canCredit) {
        toast(state.user?.certStatus === 'pending' ? '实名审核中，通过后可用挂账' : '请先在「我的」提交实名认证审核');
        return;
      }
      $$(selector + ' .choice-pill').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      state.form[key] = b.dataset.val;
      calcEstimate();
    })
  );
}


function confirmMiniappSheet(title, message, confirmLabel = '确认支付') {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:9999;background:rgba(15,28,22,0.52);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:20px;opacity:0;transition:opacity 0.2s ease;';
    const card = document.createElement('div');
    card.style.cssText =
      'width:100%;max-width:340px;background:#fff;border-radius:18px;padding:20px 18px 16px;box-shadow:0 20px 50px rgba(0,0,0,0.24);border:1px solid rgba(25,84,56,0.12);font-family:inherit;opacity:0;transform:translateY(16px) scale(0.95);transition:transform 0.26s cubic-bezier(0.16,1,0.3,1),opacity 0.2s ease;';

    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-size:16px;font-weight:700;color:#173d2b;margin-bottom:8px;';
    titleEl.textContent = title;

    const msgEl = document.createElement('div');
    msgEl.style.cssText = 'font-size:13.5px;color:#4d6558;line-height:1.55;margin-bottom:18px;';
    msgEl.textContent = message;

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.style.cssText =
      'flex:1;padding:10px 0;border-radius:11px;border:1px solid #d5e2da;background:#f5f9f6;color:#3f594b;font-size:14px;font-weight:600;cursor:pointer;';
    cancelBtn.textContent = '取消';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.style.cssText =
      'flex:1.2;padding:10px 0;border-radius:11px;border:none;background:linear-gradient(135deg,#1d8f56,#157347);color:#fff;font-size:14px;font-weight:700;cursor:pointer;';
    okBtn.textContent = confirmLabel;

    actions.append(cancelBtn, okBtn);
    card.append(titleEl, msgEl, actions);

    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      overlay.style.opacity = '0';
      card.style.opacity = '0';
      card.style.transform = 'translateY(10px) scale(0.96)';
      setTimeout(() => {
        overlay.remove();
        resolve(val);
      }, 170);
    };
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close(false);
    });
    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', () => close(true));
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    requestAnimationFrame(() => {
      overlay.style.opacity = '1';
      card.style.opacity = '1';
      card.style.transform = 'translateY(0) scale(1)';
    });
  });
}

export async function payMiniappOrder(orderId) {
  const pending = await api('/api/miniapp/order/pay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId }),
  });
  if (pending.paymentStatus === 'succeeded') {
    toast('该订单已付款');
    return true;
  }
  const ok = await confirmMiniappSheet(
    '模拟支付确认',
    `确认对订单 ${orderId} 完成模拟微信支付 ¥${Number(pending.amount).toFixed(2)}？`,
    `支付 ¥${Number(pending.amount).toFixed(2)}`
  );
  if (!ok) return false;
  const result = await api('/api/miniapp/payment/confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paymentId: pending.paymentId }),
  });
  if (result.paymentStatus !== 'succeeded') throw new Error('支付仍未完成');
  toast('模拟支付成功');
  return true;
}

function renderOrders() {
  let list = state.orders;
  if (state.filter === 'active') {
    list = list.filter((o) => o.isActive);
  } else if (state.filter === 'credit') {
    list = list.filter((o) => o.isCreditPending || o.isUnpaid);
  } else if (state.filter === 'done') {
    list = list.filter((o) => o.settlementStatus === 'settled');
  }

  const box = $('#orderList');
  if (!list.length) {
    box.innerHTML = `
      <div style="background:#fff;border-radius:18px;padding:44px 20px;text-align:center;color:var(--muted);border:1px solid var(--line)">
        <div style="font-size:28px;margin-bottom:8px">🌾</div>
        <b style="color:var(--pine);display:block;margin-bottom:4px">暂无该状态订单</b>
        <span style="font-size:12px">点击底部“首页”即可随时预约无人机作业</span>
      </div>`;
    return;
  }

  box.innerHTML = list
    .map((o) => {
      if (o.demoBatch) {
        const scale = [o.weightKg + ' kg', o.acreage ? o.acreage + ' 亩' : '', o.operationRadiusKm ? '作业半径 ' + o.operationRadiusKm + ' km' : ''].filter(Boolean).join(' · ');
        return `<div class="order-card"><div class="oc-top">
          <span class="oc-svc">${escHtml(o.serviceLabel)} #${escHtml(o.id)}</span>
          <span class="oc-badge st-pending" ${o.purposeBlocked ? 'style="color:#b91c1c;background:#fee2e2"' : ''}>${escHtml(o.stageLabel)}</span></div>
          <div class="oc-body">${escHtml(o.fromName)} → ${escHtml(o.toName)}
          <div class="oc-meta">${escHtml(scale)}</div>
          <div>${escHtml(o.flightText)}</div>${escHtml(o.landTransfer?.etaCommitText || '')}</div></div>`;
      }
      let badgeCls = 'st-done';
      let badgeTxt = '已完成';
      let stepLevel = 4;
      if (o.status === 'land_transfer' || o.isLandTransfer) {
        badgeCls = 'st-credit'; badgeTxt = '🚚 气象熔断·转陆运中'; stepLevel = 3;
      } else if (o.status === 'weather_postponed') {
        badgeCls = 'st-pending'; badgeTxt = '气象停飞 · 等待调度安排'; stepLevel = 2;
      } else if (o.status === 'pending') {
        badgeCls = 'st-pending'; badgeTxt = o.canPay && o.payMode === 'wechat' ? '等待付款' : '待飞手接单'; stepLevel = 1;
      } else if (o.status === 'assigned') {
        badgeCls = 'st-flying'; badgeTxt = '飞手已接单·准备起飞'; stepLevel = 2;
      } else if (o.status === 'in_flight') {
        badgeCls = 'st-flying'; badgeTxt = '无人机作业飞行中'; stepLevel = 3;
      } else if (o.status === 'cancelled') {
        badgeCls = 'st-done'; badgeTxt = '已取消'; stepLevel = 0;
      } else if (o.status === 'partial') {
        badgeCls = 'st-credit'; badgeTxt = '合运部分取消 · 待处理'; stepLevel = o.deliveredCount > 0 ? 3 : 1;
      } else if (o.isCreditPending) {
        badgeCls = 'st-credit'; badgeTxt = '已完工·挂账待结'; stepLevel = 4;
      }

      const isPointToPoint = o.serviceType === 'lift' || o.serviceType === 'downlink';
      const routeDesc = isPointToPoint
        ? `航线：${o.fromName} → ${o.toName}`
        : `地块：${o.plotName}（就近 ${o.toName}）`;
      const workSpec = o.serviceType === 'downlink'
        ? `普通包裹 · 回程顺路搭载 ${o.weightKg} kg${o.crop ? ' · ' + o.crop : ''}`
        : o.serviceType === 'lift'
          ? `吊运 ${o.weightKg} kg${o.crop ? ' · ' + o.crop : ''}`
          : o.serviceType === 'patrol'
            ? `植保巡田 ${o.acreage || 15} 亩${o.crop ? ' · ' + o.crop : ''}`
            : `${o.acreage || 10} 亩${o.crop ? ' · ' + o.crop : ''}`;

      const pendingSortieIds = undeliveredSortieSet(o);
      const matchingLive = Object.values(state.liveDrones).filter(
        (dr) => isDroneStillEnroute(dr) && pendingSortieIds.has(dr.orderId)
      );
      const allPickup = matchingLive.length
        ? matchingLive.every((dr) => dr.legTarget === 'pickup')
        : (o.legTarget === 'pickup');
      const targetWord = allPickup ? '距取货点' : '距终点';
      const arriveSuffix = allPickup ? '到达取货点' : '到达';
      const liveDist = matchingLive.length
        ? Math.max(...matchingLive.map((d) => (allPickup ? (d.distToPickupM ?? d.legDistM ?? 0) : (d.legDistM ?? d.distToDestM ?? 0))))
        : o.distToDestM;
      const liveEta = matchingLive.length
        ? Math.max(...matchingLive.map((d) => (allPickup ? (d.legEtaSec ?? d.etaSec ?? 0) : (d.legEtaSec ?? d.etaSec ?? 0))))
        : o.etaSec;
      const isTrackable = o.isActive || o.status === 'partial';
      const distText = liveDist != null
        ? (liveDist >= 1000 ? `${(liveDist / 1000).toFixed(2)} km` : `${Math.round(liveDist)} m`)
        : null;
      const droneSummary = o.sortieCount > 1
        ? `${o.sortieCount}架次协同 · 已达 ${o.deliveredCount || 0}/${o.sortieCount}${o.cancelledCount ? ` · 已取消 ${o.cancelledCount} 架次` : ''}${o.droneIds?.length ? ` (${o.droneIds.join('/')})` : ''}`
        : (o.droneId ? `派单机体：<b>${o.droneId}</b>` : '');

      const paymentText = { unpaid: '未付款', pending: '付款待确认', partial: '部分已付', succeeded: '已付款', cancelled: '支付已关闭' }[o.paymentStatus];
      const settlementText = { not_due: o.payMode === 'credit' ? '挂账待履约' : '待履约', pending: '待结算', settled: '已结清', cancelled: '结算已关闭', review: '待核对' }[o.settlementStatus];
      const financialText = o.refundStatus === 'succeeded'
        ? `已退款 ¥${Number(o.refundAmount).toFixed(2)}` : [paymentText, settlementText].filter(Boolean).join(' · ');
      return `
        <div class="order-card">
          <div class="oc-top">
            <span class="oc-svc">${o.serviceLabel} <span style="font-weight:400;color:var(--muted);font-size:11.5px">#${o.displayId || o.id}</span></span>
            <span class="oc-badge ${badgeCls}">${badgeTxt}</span>
          </div>
          <div class="oc-body">
            <div>${routeDesc}</div>
            <div class="oc-meta">
              <span>${workSpec}</span>
              <span>预约：${o.schedule}</span>
              ${droneSummary ? `<span>${droneSummary}</span>` : ''}
            </div>
            ${(o.status === 'land_transfer' || o.isLandTransfer) ? `
            <div style="margin-top:8px;padding:9px 11px;border-radius:11px;background:linear-gradient(135deg,#fff5e8,#ffe8cc);border:1px solid #ff9c3b;color:#9a3c00;font-size:12px;line-height:1.5">
              <div style="font-weight:700;color:#c24b00">⛈ 气象熔断 · 机器停飞，订单持续有效</div>
              <div>🚚 ${o.landTransfer?.batchNo || '村镇接驳班线 01'} · ${o.landTransfer?.etaCommitText || '已自动转彭城坝公路陆运接驳，预计 25 分钟内送达'}</div>
            </div>` : isTrackable && o.status !== 'weather_postponed' ? `
            <div class="oc-track-bar" data-track="${o.id}">
              <span>🛰️ ${distText ? `${targetWord} <b>${distText}</b>${liveEta ? ` · 约 ${liveEta} 秒${arriveSuffix}` : ''}` : '正在等待无人机起飞...'}</span>
              <span style="font-weight:700">实时位置 ›</span>
            </div>` : ''}
            ${stepLevel > 0 ? `
            <div class="oc-steps">
              <span class="oc-step ${stepLevel >= 1 ? 'done' : ''}"><i></i>下单</span>
              <span class="oc-step ${stepLevel >= 2 ? 'done' : ''}"><i></i>接单</span>
              <span class="oc-step ${stepLevel >= 3 ? 'done' : ''}"><i></i>作业</span>
              <span class="oc-step ${stepLevel >= 4 ? 'done' : ''}"><i></i>完成</span>
            </div>` : ''}
          </div>
          <div class="oc-foot">
            <div class="oc-price">¥${o.amount}<small>${financialText}</small></div>
            <div class="oc-btns">
              ${o.canCancel ? `<button class="btn-sm" data-cancel="${o.id}">取消</button>` : ''}
              ${isTrackable ? `<button class="btn-sm primary" data-track="${o.id}">地图追踪</button>` : `<button class="btn-sm primary" data-reorder="${o.id}">再来一单</button>`}
              ${o.canPay ? `<button class="btn-sm amber" data-pay="${o.id}">${o.canSettle ? '支付待结账单' : '立即付款'}</button>` : ''}
            </div>
          </div>
        </div>`;
    })
    .join('');

  $$('[data-track]').forEach((b) =>
    b.addEventListener('click', () => openTrackView(b.dataset.track))
  );

  $$('[data-pay]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (b.disabled) return;
      b.disabled = true;
      try {
        await payMiniappOrder(b.dataset.pay);
      } catch (e) { toast(e.message); }
      finally { b.disabled = false; loadOrders(); }
    })
  );

  $$('[data-cancel]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        const result = await api('/api/miniapp/order/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: b.dataset.cancel }),
        });
        toast(result.refundStatus === 'succeeded' ? `订单已取消，已模拟退款 ¥${Number(result.refundAmount).toFixed(2)}` : '订单已取消');
        loadOrders();
      } catch (e) { toast(e.message); }
    })
  );

  $$('[data-reorder]').forEach((b) =>
    b.addEventListener('click', () => {
      const o = state.orders.find((x) => x.id === b.dataset.reorder);
      if (!o) return;
      openOrderSheet(o.serviceType, {
        fromPort: o.fromPort,
        toPort: o.toPort,
        plotName: o.plotName,
        weightKg: o.weightKg,
        acreage: o.acreage || 12,
        crop: o.crop || CROPS_BY_SVC[o.serviceType][0],
      });
    })
  );
}



let homeReqInFlight = false;
export async function loadHome() {
  if (homeReqInFlight) return;
  homeReqInFlight = true;
  try {
    const data = await api('/api/miniapp/home');
    const prevMelt = Boolean(state.home?.weatherMeltdown?.active);
    const nextMelt = Boolean(data?.weatherMeltdown?.active);
    state.home = data;
    if (nextMelt && !prevMelt) {
      toast(data.weatherMeltdown?.etaCommitText || '大风气象熔断，低空任务暂停');
    }
    $('#homeFleetText').textContent = nextMelt
      ? `气象熔断 · 暂停飞行`
      : `附近 ${data.availableDrones} 架空闲 / 共 ${data.totalDrones} 架 T100S`;
    $('#homeEta').textContent = nextMelt ? (data.weatherMeltdown?.etaCommitText ? '时效详见订单' : '等待调度安排') : `最快 ${data.etaMin} 分钟到场`;
    $('#weatherBadge').textContent = data.weather.badge;
    $('#weatherShort').innerHTML = `${data.weather.tempC}°C · ${data.weather.wind} · <span style="white-space:nowrap">降水${data.weather.rainProb}</span>`;

    const optsHtml = data.vertiports
      .map((p) => `<option value="${p.id}">${p.name} (${p.id})</option>`)
      .join('');
    $('#inpFromPort').innerHTML = optsHtml;
    $('#inpToPort').innerHTML = optsHtml;
    syncFormUI();
  } catch (e) {
    console.warn('home load fail', e);
  } finally {
    homeReqInFlight = false;
  }
}

let ordersReqInFlight = false;
export async function loadOrders() {
  if (!state.token || !state.user) return;
  if (ordersReqInFlight) return;
  ordersReqInFlight = true;
  try {
    const data = await api('/api/miniapp/orders');
    state.orders = data.orders;
    state.stats = data.stats;

    const active = data.orders.filter((o) => o.isActive && !o.demoBatch);
    const badge = $('#tabOrderBadge');
    badge.textContent = active.length;
    badge.classList.toggle('show', active.length > 0);

    if (active.length > 0) {
      const top = active[0];
      const sIds = undeliveredSortieSet(top);
      const mLive = Object.values(state.liveDrones).filter((d) => isDroneStillEnroute(d) && sIds.has(d.orderId));
      const allPick = mLive.length ? mLive.every((d) => d.legTarget === 'pickup') : (top.legTarget === 'pickup');
      const dM = mLive.length
        ? Math.max(...mLive.map((d) => (allPick ? (d.distToPickupM ?? d.legDistM ?? 0) : (d.legDistM ?? d.distToDestM ?? 0))))
        : top.distToDestM;
      const isLandTop = top.status === 'land_transfer' || Boolean(top.isLandTransfer);
      const postponed = top.status === 'weather_postponed';
      const fleetTxt = postponed ? '气象停飞' : isLandTop
        ? '气象熔断 · 地面陆运接驳中'
        : top.sortieCount > 1
        ? `${top.droneIds?.length ? top.droneIds.join('/') + ' ' : ''}${top.sortieCount}架协同`
        : (top.droneId ? `${top.droneId} 飞行中` : '正在派单');
      $('#liveBanner').style.display = 'flex';
      $('#liveBanner').dataset.orderId = top.id;
      $('#liveBannerTitle').textContent = `${top.serviceLabel}（#${top.displayId || top.id}）· ${fleetTxt}`;
      $('#liveBannerSub').textContent = postponed ? '等待调度安排' : isLandTop
        ? (top.landTransfer?.etaCommitText || '机器停飞，订单持续有效 · 村道接驳车送达中')
        : dM != null
        ? `${allPick ? '距取货点' : '距终点'} ${Math.round(dM)} m · 点击实时追踪无人机位置`
        : `${top.plotName || top.toName} · 点击查看实时地图定位`;
    } else {
      $('#liveBanner').style.display = 'none';
      delete $('#liveBanner').dataset.orderId;
    }

    $('#kpiTotal').textContent = data.stats.total || 0;
    $('#kpiCredit').textContent = '¥' + (data.stats.creditAmount || 0);
    $('#kpiAcres').textContent = (data.stats.totalAcres || 0) + '亩';
    const cBadge = $('#creditBadge');
    if (data.stats.creditCount > 0) {
      cBadge.style.display = 'inline-block';
      cBadge.textContent = `${data.stats.creditCount} 笔待结`;
    } else {
      cBadge.style.display = 'none';
    }

    if (state.tab === 'orders') renderOrders();
  } catch (e) {
    console.warn('orders load fail', e);
  } finally {
    ordersReqInFlight = false;
  }
}



export function bindOrderEvents() {
  $$('[data-open-order]').forEach((el) =>
    el.addEventListener('click', () => openOrderSheet(el.dataset.openOrder))
  );

  $('#closeOrderSheet').addEventListener('click', () => $('#orderSheet').classList.remove('open'));
  $('#closeModalSheet').addEventListener('click', () => $('#modalSheet').classList.remove('open'));
  ['#orderSheet', '#modalSheet', '#authSheet'].forEach((sel) => {
    const mask = $(sel);
    mask?.addEventListener('click', (e) => {
      if (e.target !== mask) return;
      if (sel === '#authSheet') state.pendingAction = null;
      mask.classList.remove('open');
    });
  });

  $$('#serviceTabs .seg-btn').forEach((b) =>
    b.addEventListener('click', () => {
      state.form.serviceType = b.dataset.svc;
      syncFormUI();
    })
  );

  $$('.step-btn').forEach((b) =>
    b.addEventListener('click', () => {
      const delta = Number(b.dataset.step);
      if (b.dataset.target === 'weight') {
        if (state.form.serviceType === 'downlink') {
          const step = delta > 0 ? 1 : -1;
          state.form.weightKg = Math.max(1, Math.min(15, state.form.weightKg + step));
        } else {
          state.form.weightKg = Math.max(5, Math.min(95, state.form.weightKg + delta));
        }
      } else {
        state.form.acreage = Math.max(3, Math.min(200, state.form.acreage + delta));
      }
      syncFormUI();
    })
  );



  bindChoiceGroup('#schedulePills', 'schedule');
  bindChoiceGroup('#payPills', 'payMode');
  bindChoiceGroup('#prioPills', 'priority');

  $('#inpFromPort').addEventListener('change', (e) => { state.form.fromPort = e.target.value; calcEstimate(); });
  $('#inpToPort').addEventListener('change', (e) => { state.form.toPort = e.target.value; calcEstimate(); });
  $('#inpPlotName').addEventListener('input', (e) => { state.form.plotName = e.target.value; });



  $$('.preset-item').forEach((el) =>
    el.addEventListener('click', () => {
      const p = PRESETS[el.dataset.preset];
      if (p) openOrderSheet(p.serviceType, p);
    })
  );

function choosePayModeDialog(estAmountText) {
  return new Promise((resolve) => {
    const c = state.credit;
    const canCredit = c ? Boolean(c.canCredit) : !!state.user?.canCredit;
    const avail = Number(c?.availableCredit ?? state.user?.availableCredit ?? 2000);
    const limit = Number(c?.creditLimit ?? state.user?.creditLimit ?? 2000);
    const denyTxt = c?.creditDenyReason || '暂未开通先用后付';

    const overlay = document.createElement('div');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:220;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(12,26,20,0.52);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);';
    const card = document.createElement('div');
    card.style.cssText =
      'width:min(350px,100%);border-radius:20px;background:#fff;padding:18px;box-shadow:0 24px 56px rgba(10,25,18,0.28);';
    card.innerHTML = `
      <div style="font-size:16px;font-weight:700;color:#123c2c;margin-bottom:6px">选择下单结算方式</div>
      <div style="font-size:12px;color:#5c7469;margin-bottom:14px">预估费用 <b style="color:#0f5132">${estAmountText}</b> · 请选择支付方式后正式提交</div>
      <div style="display:flex;flex-direction:column;gap:10px">
        <button type="button" data-pick="wechat" style="text-align:left;padding:12px 14px;border-radius:14px;border:1.5px solid #16a34a;background:#f0fdf4;cursor:pointer">
          <div style="font-size:14px;font-weight:700;color:#14532d">💳 立即支付</div>
          <div style="font-size:11.5px;color:#166534;margin-top:3px">在线完成付款，订单立即进入智能调度派单</div>
        </button>
        <button type="button" data-pick="credit" ${canCredit ? '' : 'disabled'} style="text-align:left;padding:12px 14px;border-radius:14px;border:1.5px solid ${canCredit ? '#0284c7' : '#e2e8f0'};background:${canCredit ? '#f0f9ff' : '#f8fafc'};cursor:${canCredit ? 'pointer' : 'not-allowed'};opacity:${canCredit ? '1' : '0.68'}">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span style="font-size:14px;font-weight:700;color:${canCredit ? '#0c4a6e' : '#64748b'}">🌾 先用后付</span>
            <span style="font-size:11px;font-weight:700;color:${canCredit ? '#0369a1' : '#94a3b8'}">${canCredit ? `可用额度 ¥${avail.toFixed(0)}/¥${limit.toFixed(0)}` : '暂未开通先用后付'}</span>
          </div>
          <div style="font-size:11.5px;color:${canCredit ? '#075985' : '#94a3b8'};margin-top:3px">
            ${canCredit ? '免预付直接派单作业，完工后自动生成待付款账单' : denyTxt}
          </div>
        </button>
      </div>
      <button type="button" data-pick="cancel" style="width:100%;margin-top:12px;padding:9px;border-radius:12px;border:1px solid #d7e3dc;background:#f6faf7;color:#475569;font-weight:600;cursor:pointer">返回修改订单</button>
    `;
    const close = (val) => {
      overlay.remove();
      resolve(val);
    };
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close(null);
    });
    card.querySelectorAll('[data-pick]').forEach((b) =>
      b.addEventListener('click', () => {
        const v = b.dataset.pick;
        if (v === 'cancel') close(null);
        else close(v);
      })
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  });
}

  // 提交订单
  $('#submitOrderBtn').addEventListener('click', async () => {
    const btn = $('#submitOrderBtn');
    if (btn.disabled) return;
    await loadMe(true);
    // 规则 ③：逾期未付款强拦截，不结清不能下新单
    if (state.credit && state.credit.overdueCount > 0) {
      const goMine = await confirmMiniappSheet(
        '存在逾期未付款账单',
        `您当前有 ${state.credit.overdueCount} 笔逾期账单（欠款 ¥${Number(state.credit.overdueAmount).toFixed(2)}），结清欠款前无法下新单，是否立即前往「待付款账单」结账？`,
        '前往待付款账单'
      );
      if (goMine) {
        $('#orderSheet').classList.remove('open');
        switchTab('mine');
      }
      return;
    }
    // 规则 ①：下单弹出【立即支付】/【先用后付】二选一对话框
    const pickedPayMode = await choosePayModeDialog($('#estPrice').textContent || '¥140');
    if (!pickedPayMode) return;
    state.form.payMode = pickedPayMode;
    $$('#payPills .choice-pill').forEach((x) => x.classList.toggle('active', x.dataset.val === pickedPayMode));

    btn.disabled = true;
    btn.textContent = '发布中...';
    try {
      const isPointToPoint = state.form.serviceType === 'lift' || state.form.serviceType === 'downlink';
      const toPortObj = (state.home?.vertiports || []).find((p) => p.id === state.form.toPort);
      const payload = {
        ...state.form,
        payMode: pickedPayMode,
        remark: $('#inpRemark').value.trim(),
        fromPort: isPointToPoint ? state.form.fromPort : 'P04',
        plotName: isPointToPoint ? (toPortObj?.name || '') : state.form.plotName,
      };
      const res = await api('/api/miniapp/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      $('#orderSheet').classList.remove('open');
      switchTab('orders');
      if (res.order.payMode === 'wechat') {
        try { await payMiniappOrder(res.order.id); }
        catch (e) { toast('付款未完成：' + e.message); }
      } else {
        toast('已选先用后付，正在调度派单（完工后生成待付款账单）');
        openTrackView(res.order.id);
      }
      Promise.all([loadOrders(), loadHome(), loadMe(true)]).catch(() => {});
    } catch (e) {
      toast('下单失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '确认发布订单';
    }
  });



  $$('#orderFilters .f-chip').forEach((b) =>
    b.addEventListener('click', () => {
      $$('#orderFilters .f-chip').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      state.filter = b.dataset.filter;
      renderOrders();
    })
  );



  $('#liveBanner').addEventListener('click', () => {
    const oid = $('#liveBanner').dataset.orderId;
    if (oid) openTrackView(oid);
    else switchTab('orders');
  });
}

hooks.loadOrders = loadOrders;
hooks.openOrderSheet = openOrderSheet;
hooks.payMiniappOrder = payMiniappOrder;
