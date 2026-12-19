// 飞手端接入申报与审批状态查询
import { state, $, $$, escHtml, toast, api, PILOT_PHONE_KEY, requireLogin, switchTab } from './state.js';

let pilotMode = false;
// PILOT_PHONE_KEY imported 'yunyi.pilot.phone';

export function syncPilotPortSelect() {
  const sel = $('#pfHomePort');
  const ports = state.home?.vertiports || [{ id: 'P04', name: '彭城坝·主枢纽' }];
  if (sel && !sel.options.length) {
    sel.innerHTML = ports.map((p) => `<option value="${p.id}">${p.id} · ${p.name}</option>`).join('');
  }
}

export async function loadPilotDevices() {
  const listEl = $('#pilotDeviceList');
  if (!listEl) return;
  const keyword = ($('#pilotQueryPhone')?.value || '').trim();
  const filter = keyword ? '?' + (/^\d+$/.test(keyword) ? 'phone=' : 'droneId=') + encodeURIComponent(keyword) : '';
  try {
    const r = await api('/api/pilot/my-devices' + filter, { skipAuthReset: true });
    const devs = r.devices || [];
    if (!devs.length) {
      listEl.innerHTML = '<div style="font-size:12px;color:var(--muted)">暂无报备记录，请在下方提交飞手与无人机信息。</div>';
      return;
    }
    listEl.innerHTML = devs.map((d) => {
      const ok = d.reviewStatus === 'approved';
      const rej = d.reviewStatus === 'rejected';
      const badgeBg = ok ? '#e3f5eb' : rej ? '#fee2e2' : '#fef3c7';
      const badgeClr = ok ? '#16794c' : rej ? '#b91c1c' : '#b45309';
      const badgeTxt = ok ? (d.canAcceptOrders ? '✅ 已准入 · 可接单' : '已准入 · 暂不可接单') : rej ? '❌ 已驳回' : '⏳ 待 A 岗审核';
      return `
        <div style="border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:#fff">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <b style="color:var(--pine);font-size:13.5px">${escHtml(d.droneId)} · ${escHtml(d.model)}</b>
            <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;background:${badgeBg};color:${badgeClr}">${badgeTxt}</span>
          </div>
          <div style="font-size:12px;color:var(--ink);line-height:1.6">
            常驻 ${escHtml(d.homePort)} · 电量 ${d.battery}% · 电池循环 ${d.batteryCycles}/300 · 健康分 ${d.healthScore}<br>
            飞手：${escHtml(d.pilotName || '—')} (${escHtml(d.pilotPhone || '—')}) · 载重 ${d.maxPayloadKg}kg · 半径 ${d.radiusKm}km
          </div>
          <div style="font-size:11.5px;color:${rej ? '#b91c1c' : 'var(--muted)'};margin-top:3px">
            ${rej ? '驳回原因：' + escHtml(d.rejectReason || '未达准入要求') : escHtml(d.eligibilityText + ' · ' + d.maintHint)}
          </div>
        </div>
      `;
    }).join('');
  } catch (e) {
    listEl.innerHTML = `<div style="font-size:12px;color:#b91c1c">${escHtml(e.message)}</div>`;
  }
}

export function togglePilotMode(force) {
  pilotMode = force != null ? !!force : !pilotMode;
  const tabbar = document.querySelector('.tabbar');
  const vp = document.querySelector('.viewport');
  if (vp) vp.scrollTop = 0;
  if (pilotMode) {
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-pilot'));
    if (tabbar) tabbar.classList.add('is-hidden');
    $('#roleSwitchBtn').textContent = '⇄ 切换农户端';
    $('#navTitle').textContent = '翼联新农 · 飞手端';
    syncPilotPortSelect();
    if (state.user) {
      if (!$('#pfName').value) $('#pfName').value = state.user.name || '';
      if (!$('#pfPhone').value) $('#pfPhone').value = state.user.phone || '';

    } else {
      const savedPhone = localStorage.getItem(PILOT_PHONE_KEY) || '';
      if (savedPhone && !$('#pfPhone').value) $('#pfPhone').value = savedPhone;
    }
    loadPilotDevices();
  } else {
    if (tabbar) tabbar.classList.remove('is-hidden');
    $('#roleSwitchBtn').textContent = '⇄ 切换飞手端';
    switchTab(state.tab || 'home');
  }
}



export function isPilotMode() {
  return pilotMode;
}

export function bindPilotEvents() {
  $('#roleSwitchBtn').addEventListener('click', () => togglePilotMode());
  $('#menuSwitchPilot').addEventListener('click', () => togglePilotMode(true));
  $('#pilotRefreshBtn')?.addEventListener('click', loadPilotDevices);

  $('#pilotSubmitBtn')?.addEventListener('click', () => requireLogin(async () => {
    const payload = {
      pilotName: $('#pfName').value.trim() || state.user?.name || '',
      pilotPhone: $('#pfPhone').value.trim() || state.user?.phone || '',
      droneId: $('#pfDroneId').value.trim(),
      model: $('#pfModel').value,
      maxPayloadKg: Number($('#pfPayload').value),
      radiusKm: Number($('#pfRadius').value),
      homePort: $('#pfHomePort').value || 'P04',
      airspaceZone: $('#pfAirspace').value.trim(),
      weeklySlots: $('#pfSlots').value.trim(),
      serviceTypes: $('#pfServices').value.trim(),
      batteryCycles: Number($('#pfCycles').value),
      insuranceExpiry: $('#pfInsurance').value,
      lastMaint: $('#pfMaint').value,
    };
    try {
      const r = await api('/api/pilot/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      localStorage.setItem(PILOT_PHONE_KEY, payload.pilotPhone);
      $('#pfDroneId').value = '';
      toast(`已提交 ${r.droneId}，进入 A 岗待审核队列`);
      await loadPilotDevices();
    } catch (e) {
      toast(e.message || '提交失败');
    }
  }));
}
