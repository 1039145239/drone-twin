/**
 * A 岗 · 物流与经营数据分析独立工作台（双源建档审核、6卡监控、四联健康画像、总收益与敏感性弹性分析）
 */

import { fetchFarmerAuditList, renderFarmerAuditSection, bindFarmerAuditEvents } from './farmerAudit.js';
import { openDroneProfileForm } from './droneProfileForm.js';

export const fmt = (n, d = 0) =>
  Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });

function escapeText(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function donutSvg(parts, size = 112, unit = '元') {
  const total = parts.reduce((s, p) => s + Number(p.value || 0), 0);
  const r = size / 2 - 10;
  const cx = size / 2;
  const cy = size / 2;
  let acc = 0;
  const segs = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const a0 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
      acc += p.value;
      const a1 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const x0 = cx + r * Math.cos(a0);
      const y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1);
      const y1 = cy + r * Math.sin(a1);
      return `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" stroke="${p.color}" stroke-width="14" fill="none"/>`;
    })
    .join('');
  const txt = total >= 10000 ? `${(total / 10000).toFixed(1)}万` : String(Math.round(total));
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${cx}" cy="${cy}" r="${r}" stroke="rgba(120,170,210,.18)" stroke-width="14" fill="none"/>
    ${segs}
    <text x="${cx}" y="${cy - 1}" text-anchor="middle" fill="#eaf5ff" font-size="15" font-weight="700">${txt}</text>
    <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#7f93a6" font-size="9.5">${unit}</text>
  </svg>`;
}

function radarSvg(items = [], size = 220) {
  const cx = size / 2;
  const cy = size / 2;
  const maxR = size * 0.34;
  const n = items.length || 5;
  const rings = [0.4, 0.7, 1.0].map((k) => {
    const pts = items.map((_, i) => {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      return `${(cx + maxR * k * Math.cos(a)).toFixed(1)},${(cy + maxR * k * Math.sin(a)).toFixed(1)}`;
    }).join(' ');
    return `<polygon points="${pts}" fill="none" stroke="rgba(120,170,210,0.22)" stroke-width="1"/>`;
  }).join('');
  const axes = items.map((it, i) => {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const x2 = cx + maxR * Math.cos(a);
    const y2 = cy + maxR * Math.sin(a);
    const lx = cx + (maxR + 22) * Math.cos(a);
    const ly = cy + (maxR + 18) * Math.sin(a);
    return `
      <line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="rgba(120,170,210,0.2)" stroke-width="1"/>
      <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="#cfe6ff" font-size="10.5">${it.label} ${it.score}</text>
    `;
  }).join('');
  const polyPts = items.map((it, i) => {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const r = maxR * Math.max(0.15, Math.min(1, Number(it.score || 0) / 100));
    return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
  }).join(' ');
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    ${rings}
    ${axes}
    <polygon points="${polyPts}" fill="rgba(40,215,255,0.24)" stroke="#28d7ff" stroke-width="2"/>
  </svg>`;
}

function batteryCurveSvg(curve = [], curCycles = 80, maxCycles = 300, w = 380, h = 150) {
  if (!curve.length) return '';
  const padL = 32, padR = 14, padT = 16, padB = 24;
  const cw = w - padL - padR, ch = h - padT - padB;
  const xFor = (c) => padL + (Math.min(maxCycles, Math.max(0, c)) / Math.max(1, maxCycles)) * cw;
  const yFor = (cap) => padT + (1 - Math.max(0, Math.min(1, (cap - 60) / 45))) * ch;

  const pts = curve.map((pt) => `${xFor(pt.cycles).toFixed(1)},${yFor(pt.capPct).toFixed(1)}`).join(' ');
  const curRatio = Math.min(1, curCycles / Math.max(1, maxCycles));
  const curCap = Math.max(68, 100 - 28 * Math.pow(curRatio, 1.22));
  const cx = xFor(curCycles);
  const cy = yFor(curCap);
  const warnX = xFor(maxCycles * 0.6);

  return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}">
    <line x1="${warnX.toFixed(1)}" y1="${padT}" x2="${warnX.toFixed(1)}" y2="${h - padB}" stroke="rgba(255,176,32,0.55)" stroke-dasharray="4 3"/>
    <text x="${warnX.toFixed(1)}" y="${padT + 9}" text-anchor="middle" fill="#ffb020" font-size="9">60%寿命预警线</text>
    <polyline fill="none" stroke="#2be08a" stroke-width="2.4" points="${pts}"/>
    <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="${curRatio > 0.6 ? '#ffb020' : '#28d7ff'}" stroke="#fff" stroke-width="1.5"/>
    <text x="${Math.min(w - 60, Math.max(padL + 36, cx)).toFixed(1)}" y="${(cy - 9).toFixed(1)}" text-anchor="middle" fill="#eaf6ff" font-size="9.5">当前 ${curCycles}次 (${curCap.toFixed(1)}%)</text>
    <text x="${padL}" y="${h - 6}" fill="#849bb0" font-size="9">0次</text>
    <text x="${w / 2}" y="${h - 6}" text-anchor="middle" fill="#849bb0" font-size="9">${Math.round(maxCycles * 0.5)}次</text>
    <text x="${w - padR}" y="${h - 6}" text-anchor="end" fill="#849bb0" font-size="9">${maxCycles}次</text>
  </svg>`;
}

function compareChartSvg(series = [], mode = 'orders', w = 440, h = 155) {
  if (!series.length) return '<div class="muted small">暂无对比数据</div>';
  const isProfit = mode === 'profit';
  const title = isProfit ? '毛利（元）' : '订单量（单）';
  const padL = isProfit ? 45 : 30, padR = 16, padT = 12, padB = 24;
  const cw = w - padL - padR, ch = h - padT - padB;
  const predVals = series.map((s) => isProfit ? s.predProfit : s.predOrders);
  const actVals = series.map((s) => isProfit ? s.actualProfit : s.actualOrders);
  const values = [...predVals, ...actVals].filter(Number.isFinite);
  const low = Math.min(0, ...values), high = Math.max(0, ...values);
  const desiredStep = (high - low) / 3 || 1;
  const magnitude = 10 ** Math.floor(Math.log10(desiredStep));
  const step = Math.ceil(desiredStep / magnitude) * magnitude;
  const firstTick = Math.floor(low / step);
  const lastTick = Math.max(firstTick + 1, Math.ceil(high / step));
  const xAt = (i) => padL + i / Math.max(1, series.length - 1) * cw;
  const yAt = (value) => padT + (lastTick - value / step) / (lastTick - firstTick) * ch;
  const tickFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 });
  const formatValue = (value) => {
    if (!Number.isFinite(value)) return '待归期';
    return isProfit ? `${value < 0 ? '−' : ''}¥${fmt(Math.abs(value), 2)}` : `${fmt(value, Number.isInteger(value) ? 0 : 2)} 单`;
  };
  const toPath = (vals) => vals.map((v, i) => {
    if (!Number.isFinite(v)) return '';
    const command = Number.isFinite(vals[i - 1]) ? 'L' : 'M';
    return `${command}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`;
  }).join(' ');
  const points = (vals, name, color) => vals.map((v, i) => Number.isFinite(v)
    ? `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="3" fill="${color}"><title>${escapeText(series[i].label)} · ${name} ${formatValue(v)}</title></circle>`
    : '').join('');
  const axes = Array.from({ length: lastTick - firstTick + 1 }, (_, i) => {
    const tick = (firstTick + i) * step;
    const y = yAt(tick).toFixed(1);
    return `<line x1="${padL}" x2="${w - padR}" y1="${y}" y2="${y}" stroke="${tick === 0 ? '#677f94' : '#33495c'}"/>
      <text x="${padL - 5}" y="${y}" dominant-baseline="middle" text-anchor="end" fill="#9cafc0" font-size="9">${tickFormat.format(tick)}</text>`;
  }).join('');
  const labels = series.map((s, i) => `<text x="${xAt(i).toFixed(1)}" y="${h - 6}" text-anchor="middle" fill="#849bb0" font-size="9">${escapeText(s.label)}</text>`).join('');
  return `<div class="small"><b>${title}</b></div>
    <svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${title}预测与实际趋势">
      ${axes}
      <path fill="none" stroke="#ffb020" stroke-width="2" stroke-dasharray="4 3" d="${toPath(predVals)}"/>
      <path fill="none" stroke="#28d7ff" stroke-width="2.5" d="${toPath(actVals)}"/>
      ${points(predVals, '预测', '#ffb020')}${points(actVals, '实际', '#28d7ff')}
      ${labels}
    </svg>
    <div class="muted small">${escapeText(series.at(-1).label)} · <span style="color:#ffb020">预测 ${formatValue(predVals.at(-1))}</span> · <span style="color:#28d7ff">实际 ${formatValue(actVals.at(-1))}</span></div>`;
}

function sensitivitySvg(points = [], w = 420, h = 150) {
  if (!points.length) return '';
  const padL = 24, padR = 14, padT = 16, padB = 24;
  const cw = w - padL - padR, ch = h - padT - padB;
  const maxD = Math.max(10, ...points.map((p) => p.demand));
  const maxP = Math.max(100, ...points.map((p) => p.profit));
  const minP = Math.min(0, ...points.map((p) => p.profit));
  const pSpan = Math.max(1, maxP - minP);
  const dPts = points.map((p, i) => `${(padL + (i / (points.length - 1)) * cw).toFixed(1)},${(padT + (1 - p.demand / maxD) * ch).toFixed(1)}`).join(' ');
  const pPts = points.map((p, i) => `${(padL + (i / (points.length - 1)) * cw).toFixed(1)},${(padT + (1 - (p.profit - minP) / pSpan) * ch).toFixed(1)}`).join(' ');
  return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}">
    <polyline fill="none" stroke="#ffb020" stroke-width="2.2" points="${dPts}"/>
    <polyline fill="none" stroke="#2be08a" stroke-width="2.4" points="${pPts}"/>
    <text x="${padL}" y="${h - 6}" fill="#849bb0" font-size="9">0.7×低价引流</text>
    <text x="${w / 2}" y="${h - 6}" text-anchor="middle" fill="#2be08a" font-size="9">1.0×基准点</text>
    <text x="${w - padR}" y="${h - 6}" text-anchor="end" fill="#849bb0" font-size="9">1.35×溢价</text>
  </svg>`;
}

export function createRoleAController({ state, refreshAExtras, scheduleSave, resetCost, drawAll }) {
  const aLocal = {
    tab: 'monitor', // 'monitor' | 'ledger' | 'health' | 'profit'
    animateTab: false,
    ledgerFilter: 'all',
    farmerFilter: 'all',
    farmers: null,
    compareGranularity: 'daily', // 'daily' | 'weekly'
    selectedDroneId: 'D01',
    monitor: null,
    health: null,
    healthError: false,
    sens: { batteryDeltaPct: 0, dailySorties: 1, unitPrice: 260 },
    sensInit: false,
    sensData: null,
    loadingHealth: false,
  };

  let monitorRequest;
  function loadMonitor() {
    monitorRequest ??= fetch('/api/a/monitor', { cache: 'no-store', signal: AbortSignal.timeout(3500) })
      .then((r) => {
        if (!r.ok) throw new Error('监控读取失败');
        return r.json();
      })
      .then((data) => { aLocal.monitor = data; })
      .catch(() => {
        aLocal.monitor = {
          status: 'abnormal',
          conclusion: '监控接口暂不可达，请检查本地后端。',
          cards: [{ key: 'sysHealth', label: '系统链路健康状态', value: '异常', sub: '监控接口无有效响应', tone: 'bad' }],
        };
      })
      .finally(() => { monitorRequest = null; });
    return monitorRequest;
  }

  async function loadHealth(droneId) {
    if (!droneId) return;
    aLocal.selectedDroneId = droneId;
    aLocal.loadingHealth = true;
    try {
      const r = await fetch('/api/a/health/' + encodeURIComponent(droneId), { cache: 'no-store', signal: AbortSignal.timeout(3500) });
      if (!r.ok) throw new Error('画像读取失败');
      const health = await r.json();
      if (aLocal.selectedDroneId === droneId) {
        aLocal.health = health;
        aLocal.healthError = false;
      }
    } catch {
      if (aLocal.selectedDroneId === droneId) {
        aLocal.health = null;
        aLocal.healthError = true;
      }
    } finally {
      if (aLocal.selectedDroneId === droneId) aLocal.loadingHealth = false;
    }
  }

  let farmersRequest;
  function loadFarmers() {
    farmersRequest ??= fetchFarmerAuditList()
      .then((data) => { aLocal.farmers = data; })
      .catch(() => {})
      .finally(() => { farmersRequest = null; });
    return farmersRequest;
  }

  async function refreshLive(board) {
    const tab = aLocal.tab;
    if (!board?.querySelector('#a-content') || document.visibilityState !== 'visible') return;
    const renderIfCurrent = (render) => {
      const content = board.querySelector('#a-content');
      if (state.role === 'A' && aLocal.tab === tab && content) render(content);
    };
    if (tab === 'monitor' && !monitorRequest) {
      const shown = (monitor) => JSON.stringify([monitor?.cards, monitor?.status, monitor?.conclusion, monitor?.todos]);
      const before = shown(aLocal.monitor);
      await loadMonitor();
      if (shown(aLocal.monitor) !== before) renderIfCurrent((content) => renderMonitorTab(content, aLocal.monitor, state.analytics));
    } else if (tab === 'ledger' && !farmersRequest) {
      const before = JSON.stringify(aLocal.farmers);
      await loadFarmers();
      if (JSON.stringify(aLocal.farmers) !== before) renderIfCurrent(() => renderBoard(board));
    } else if (tab === 'health' && !aLocal.loadingHealth) {
      const before = JSON.stringify([aLocal.health, aLocal.healthError]);
      await loadHealth(aLocal.selectedDroneId);
      if (JSON.stringify([aLocal.health, aLocal.healthError]) !== before) {
        renderIfCurrent((content) => renderHealthTab(content, state.ledger || []));
      }
    }
  }

  let sensitivityRequest = 0;
  async function refreshSensitivity() {
    const request = ++sensitivityRequest;
    const qs = new URLSearchParams({
      batteryDeltaPct: String(aLocal.sens.batteryDeltaPct),
      dailySorties: String(aLocal.sens.dailySorties),
      unitPrice: String(aLocal.sens.unitPrice),
    });
    try {
      const r = await fetch('/api/a/analytics?' + qs.toString(), { cache: 'no-store' });
      if (!r.ok) return;
      const data = await r.json();
      if (request === sensitivityRequest) aLocal.sensData = data;
    } catch {}
  }

  function openDeviceFormModal(existing = null) {
    const modal = document.getElementById('wb-modal');
    const box = document.getElementById('wb-box');
    if (!modal || !box) return;
    openDroneProfileForm({
      modal,
      box,
      existing,
      ports: state.ports ?? [],
      onSaved: async () => {
        await Promise.all([refreshAExtras(), loadMonitor()]);
        drawAll();
      },
    });
  }

  async function handleJudge(droneId, decision) {
    let reason = '';
    if (decision === 'rejected') {
      reason = prompt(`请填写驳回 ${droneId} 准入申请的原因：`, '保险或电池循环未达准入要求');
      if (reason === null) return;
    }
    try {
      const response = await fetch('/api/a/drone/judge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId, decision, reason }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '审核失败');
    } catch (error) {
      alert(error.message);
      return;
    }
    await Promise.all([refreshAExtras(), loadMonitor()]);
    if (aLocal.selectedDroneId === droneId) await loadHealth(droneId);
    drawAll();
  }

  function renderBoard(board) {
    if (!board) return;
    const an = state.analytics;
    const mon = aLocal.monitor;
    const devices = state.ledger || [];
    if (!aLocal.sensInit && state.cost?.param) {
      aLocal.sensInit = true;
      aLocal.sens.dailySorties = Math.max(1, Math.round((state.cost.param.annual_trips || 180) / 365));
      aLocal.sens.unitPrice = Number(state.cost.param.revenue_trip || 260);
    }
    if (!mon && aLocal.tab === 'monitor') {
      loadMonitor().then(() => { if (state.role === 'A') renderBoard(board); });
    }
    if (!aLocal.farmers && !farmersRequest) {
      loadFarmers().then(() => { if (state.role === 'A') renderBoard(board); });
    }
    if (aLocal.tab === 'health' && !aLocal.health && !aLocal.healthError && !aLocal.loadingHealth && devices.length) {
      loadHealth(aLocal.selectedDroneId || devices[0].droneId).then(() => { if (state.role === 'A') renderBoard(board); });
    }

    const pendingDevCnt = devices.filter((d) => d.reviewStatus === 'pending').length;
    const pendingFarmerCnt = aLocal.farmers?.counts?.pending || 0;
    const pendingCnt = pendingDevCnt + pendingFarmerCnt;
    board.innerHTML = `
      <div class="a-head">
        <div>
          <h2 style="margin:0;font-size:17px;color:#fff">A 岗 · 物流与经营数据分析台 <span class="badge info">同源成本引擎</span></h2>
          <div class="muted small" style="margin-top:2px">双源建档审核 · 6卡运行监控 · 四联设备健康画像 · 月度盈利与敏感性弹性验证</div>
        </div>
        <div class="a-nav">
          <button data-atab="monitor" class="${aLocal.tab === 'monitor' ? 'on' : ''}">① 运营监控与村域</button>
          <button data-atab="ledger" class="${aLocal.tab === 'ledger' ? 'on' : ''}">② 双源建档与审核${pendingCnt ? ` (${pendingCnt}待审)` : ''}</button>
          <button data-atab="health" class="${aLocal.tab === 'health' ? 'on' : ''}">③ 设备健康四联画像</button>
          <button data-atab="profit" class="${aLocal.tab === 'profit' ? 'on' : ''}">④ 总收益与弹性分析</button>
          <button id="a-btn-add" style="background:rgba(43,224,138,0.16);border-color:rgba(43,224,138,0.5);color:#72f5b4">+ 录入飞手与无人机</button>
        </div>
      </div>
      <div id="a-content"></div>
    `;

    board.querySelectorAll('[data-atab]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (aLocal.tab !== b.dataset.atab) aLocal.animateTab = true;
        aLocal.tab = b.dataset.atab;
        if (aLocal.tab === 'monitor') await loadMonitor();
        if (aLocal.tab === 'ledger') await loadFarmers();
        if (aLocal.tab === 'health') await loadHealth(aLocal.selectedDroneId || devices[0]?.droneId);
        if (aLocal.tab === 'profit' && !aLocal.sensData) await refreshSensitivity();
        renderBoard(board);
      })
    );
    board.querySelector('#a-btn-add')?.addEventListener('click', () => openDeviceFormModal(null));

    const content = board.querySelector('#a-content');
    if (aLocal.animateTab && content) {
      content.classList.add('tab-entering');
      aLocal.animateTab = false;
    }
    if (aLocal.tab === 'monitor') renderMonitorTab(content, mon, an);
    else if (aLocal.tab === 'ledger') renderLedgerTab(content, devices);
    else if (aLocal.tab === 'health') renderHealthTab(content, devices);
    else renderProfitTab(content, an);
  }

  function renderMonitorTab(content, mon, an) {
    const cards = mon?.cards || [];
    const todos = mon?.todos || [];
    const vStats = an?.villageStats || [];
    const pickedV = state.selectedVillage ? vStats.find((v) => v.id === state.selectedVillage.id || v.name === state.selectedVillage.name) : vStats[0];
    const status = mon?.status || 'waiting';
    const badge = {
      normal: ['ok', '主链路正常'], abnormal: ['bad', '存在异常项'], waiting: ['warn', '链路待验证'],
    }[status];

    content.innerHTML = `
      <div class="a-kpis6" style="margin-bottom:12px">
        ${cards.map((c) => `
          <div class="a-kpi">
            <span>${c.label}</span>
            <b class="${c.tone || ''}">${c.value}</b>
            <small>${c.sub || ''}</small>
          </div>
        `).join('')}
      </div>

      <div class="a-grid-2">
        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">今日运行健康判定与待处理推送</h3>
            <span class="badge ${badge[0]}">${badge[1]}</span>
          </div>
          <div style="padding:9px 11px;border-radius:7px;background:rgba(18,38,58,0.72);border-left:3px solid ${mon?.todayNormal ? '#2be08a' : '#ff4d5e'};margin-bottom:10px;font-size:12px;color:#eaf6ff">
            ${mon?.conclusion || '正在汇总系统状态...'}
          </div>
          ${todos.length ? todos.map((t, idx) => `
            <div class="alert-card ${t.level}" style="display:flex;align-items:center;justify-content:space-between;gap:10px">
              <div><b>${t.title}</b><span>${t.detail}</span></div>
              <button class="cmd tiny" data-todo-idx="${idx}">去处理 →</button>
            </div>
          `).join('') : '<div class="muted small">当前无待处理审核、缺项或告警事项。</div>'}
        </div>

        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">村域 / 站点月度经营下钻</h3>
            <span class="muted small">当月真实订单与已结算汇总</span>
          </div>
          <div class="subtabs pill-wrap" style="margin-bottom:8px">
            ${vStats.map((v) => `<button class="subtab ${pickedV?.id === v.id ? 'on' : ''}" data-vil="${v.id}">${v.name}</button>`).join('')}
          </div>
          ${pickedV ? `
            <div class="kv"><span class="k">选中村域</span><b class="v">${pickedV.name}</b></div>
            <div class="kv"><span class="k">月单量 / 月送达 / 准时率</span><b class="v">${pickedV.orders} 单 / ${pickedV.delivered} 单 / ${pickedV.onTimeRate == null ? '—' : `${pickedV.onTimeRate}%`}</b></div>
            <div class="kv"><span class="k">吊运与农飞规模</span><b class="v">${pickedV.kg} kg · ${pickedV.acres} 亩</b></div>
            <div class="kv"><span class="k">已结算实收 / 挂账待结</span><b class="v">¥${fmt(pickedV.settledRevenue)} / ¥${fmt(pickedV.creditPending)}</b></div>
            <div class="kv"><span class="k">已归期作业成本 / 村域毛利</span><b class="v ${pickedV.profit < 0 ? 'bad' : ''}">¥${fmt(pickedV.cost, 2)} / ${pickedV.profit == null ? '成本待归期' : `¥${fmt(pickedV.profit, 2)}`}</b></div>
          ` : '<div class="muted small">暂无村域数据</div>'}
        </div>
      </div>
    `;

    content.querySelectorAll('[data-todo-idx]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const todo = todos[Number(btn.dataset.todoIdx)];
        if (!todo) return;
        if (todo.actionType === 'review') {
          aLocal.tab = 'ledger';
          aLocal.ledgerFilter = 'pending';
          renderBoard(document.getElementById('board-a'));
        } else if (todo.actionType === 'edit') {
          const dev = (state.ledger || []).find((x) => x.droneId === todo.targetId);
          if (dev) openDeviceFormModal(dev);
        } else if (todo.actionType === 'health') {
          aLocal.tab = 'health';
          await loadHealth(todo.targetId);
          renderBoard(document.getElementById('board-a'));
        }
      })
    );
    content.querySelectorAll('[data-vil]').forEach((b) =>
      b.addEventListener('click', () => {
        state.selectedVillage = { id: b.dataset.vil };
        renderBoard(document.getElementById('board-a'));
      })
    );
  }

  function renderLedgerTab(content, devices) {
    const pendingList = devices.filter((d) => d.reviewStatus === 'pending');
    const filtered = devices.filter((d) => aLocal.ledgerFilter === 'all' || d.reviewStatus === aLocal.ledgerFilter);

    content.innerHTML = `
      ${pendingList.length ? `
        <div class="a-card" style="border-color:rgba(255,176,32,0.55);margin-bottom:12px">
          <div class="panel-head">
            <h3 class="panel-title" style="color:#ffd27a">⏳ 待评估准入队列 (${pendingList.length} 台)</h3>
            <span class="muted small">来源：A岗手录 / 小程序飞手端注册上报 · 仅通过审核可进入 C 岗运力池</span>
          </div>
          ${pendingList.map((d) => `
            <div class="alert-card warn" style="display:flex;align-items:center;justify-content:space-between;gap:12px">
              <div>
                <b>${d.droneId} · ${d.model} · 飞手 ${d.pilotName || '未填'} (${d.pilotPhone || '—'})</b>
                <span>载重 ${d.maxPayloadKg}kg · 半径 ${d.radiusKm}km · 常驻 ${d.homePort} · 电池循环 ${d.batteryCycles}次 · 来源：${d.source === 'miniapp_pilot' ? '小程序飞手端' : 'A岗手动录入'}</span>
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0">
                <button class="ctrl small go" data-judge-pass="${d.droneId}">✓ 通过准入</button>
                <button class="ctrl small danger" data-judge-rej="${d.droneId}">✗ 驳回</button>
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="a-card">
        <div class="panel-head">
          <h3 class="panel-title">全量设备与飞手台账 (${filtered.length}/${devices.length})</h3>
          <div style="display:flex;gap:6px">
            ${[['all', '全部'], ['pending', '待评估'], ['approved', '已准入'], ['rejected', '已驳回']].map(([k, lbl]) => `
              <button class="cmd tiny ${aLocal.ledgerFilter === k ? 'pressed' : ''}" data-lfilter="${k}">${lbl}</button>
            `).join('')}
          </div>
        </div>
        <div style="overflow-x:auto">
          <table class="wb-table">
            <thead>
              <tr>
                <th>编号/来源</th><th>飞手/电话</th><th>机型/载重/半径</th><th>常驻/档期</th>
                <th>电池循环</th><th>保险/维保</th><th>完整率</th><th>健康分</th><th>准入状态</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.map((d) => {
                const stCls = d.reviewStatus === 'approved' ? 'ok' : d.reviewStatus === 'rejected' ? 'bad' : 'warn';
                const stTxt = d.reviewStatus === 'approved' ? '已准入' : d.reviewStatus === 'rejected' ? '已驳回' : '待审核';
                return `<tr>
                  <td><b>${d.droneId}</b><div class="muted" style="font-size:10px">${d.source === 'miniapp_pilot' ? '小程序注册' : d.source === 'a_manual' ? 'A岗录入' : '基线建档'}</div></td>
                  <td>${d.pilotName || '<span class="muted">缺姓名</span>'}<div class="muted" style="font-size:10px">${d.pilotPhone || '缺电话'}</div></td>
                  <td>${d.model}<div class="muted" style="font-size:10px">${d.maxPayloadKg}kg · ${d.radiusKm}km</div></td>
                  <td>${d.homePort || 'P04'}<div class="muted" style="font-size:10px">${d.weeklySlots}</div></td>
                  <td><b style="color:${d.batteryCycles > 180 ? '#ffb020' : '#cfe6ff'}">${d.batteryCycles}/300</b></td>
                  <td>${d.insuranceExpiry || '<span style="color:#ff8a96">缺</span>'}<div class="muted" style="font-size:10px">${d.lastMaint || '缺'}</div></td>
                  <td><span class="badge ${d.completenessPct >= 90 ? 'ok' : 'warn'}">${d.completenessPct ?? 100}%</span></td>
                  <td><b style="color:${d.healthScore >= 85 ? '#2be08a' : d.healthScore >= 65 ? '#ffb020' : '#ff4d5e'}">${d.healthScore}</b></td>
                  <td><span class="badge ${stCls}">${stTxt}</span>${d.rejectReason ? `<div class="muted" style="font-size:10px">${escapeText(d.rejectReason)}</div>` : ''}</td>
                  <td style="white-space:nowrap">
                    ${d.reviewStatus === 'approved'
                      ? `<button class="cmd tiny warn" data-judge-rej="${d.droneId}">停用/驳回</button>`
                      : d.reviewStatus === 'rejected'
                      ? `<button class="cmd tiny" data-judge-pass="${d.droneId}">复核通过</button>`
                      : `<button class="cmd tiny" data-judge-pass="${d.droneId}">通过</button>
                         <button class="cmd tiny warn" data-judge-rej="${d.droneId}">驳回</button>`}
                    <button class="cmd tiny" data-edit-dev="${d.droneId}">改档</button>
                    <button class="cmd tiny" data-go-health="${d.droneId}">画像</button>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      ${renderFarmerAuditSection(aLocal.farmers, { filter: aLocal.farmerFilter })}
    `;

    bindFarmerAuditEvents(content, {
      actorRole: 'A',
      onFilterChange: (nextFilter) => {
        aLocal.farmerFilter = nextFilter;
        renderBoard(document.getElementById('board-a'));
      },
      onJudged: async () => {
        await loadFarmers();
        renderBoard(document.getElementById('board-a'));
      },
    });

    content.querySelectorAll('[data-lfilter]').forEach((b) =>
      b.addEventListener('click', () => { aLocal.ledgerFilter = b.dataset.lfilter; renderBoard(document.getElementById('board-a')); })
    );
    content.querySelectorAll('[data-judge-pass]').forEach((b) =>
      b.addEventListener('click', () => handleJudge(b.dataset.judgePass, 'approved'))
    );
    content.querySelectorAll('[data-judge-rej]').forEach((b) =>
      b.addEventListener('click', () => handleJudge(b.dataset.judgeRej, 'rejected'))
    );
    content.querySelectorAll('[data-edit-dev]').forEach((b) =>
      b.addEventListener('click', () => {
        const dev = devices.find((x) => x.droneId === b.dataset.editDev);
        if (dev) openDeviceFormModal(dev);
      })
    );
    content.querySelectorAll('[data-go-health]').forEach((b) =>
      b.addEventListener('click', async () => {
        aLocal.animateTab = true;
        aLocal.tab = 'health';
        await loadHealth(b.dataset.goHealth);
        renderBoard(document.getElementById('board-a'));
      })
    );
  }

  function renderHealthTab(content, devices) {
    const curId = aLocal.selectedDroneId || devices[0]?.droneId;
    const h = aLocal.health?.droneId === curId ? aLocal.health : null;
    content.innerHTML = `
      <div class="a-card" style="margin-bottom:12px">
        <div class="panel-head" style="margin-bottom:8px">
          <h3 class="panel-title">选择设备 / 机型（四联图表实时联动）</h3>
          <span class="muted small">健康分层 · 五维部件损耗雷达 · 电池衰减曲线 · 平台/飞手双端维保建议</span>
        </div>
        <div class="subtabs pill-wrap" style="margin-bottom:0">
          ${devices.map((d) => `<button class="subtab ${d.droneId === curId ? 'on' : ''}" data-hp-pick="${d.droneId}">${d.droneId} · ${d.model.replace('DJI ', '')}</button>`).join('')}
        </div>
      </div>

      ${!h ? `<div class="a-card muted small">${aLocal.healthError ? '设备健康数据暂不可读' : '正在加载设备健康画像…'}</div>` : `
        <div class="a-grid-4">
          <div class="a-card">
            <div class="panel-head">
              <h3 class="panel-title">① 健康分层评估</h3>
              <span class="badge ${h.tier.color}">${h.tier.level} · ${h.tier.score}分</span>
            </div>
            <div style="font-size:13px;color:#eaf6ff;margin-bottom:8px"><b>${h.droneId}</b> · ${h.model} · 飞手 <b>${h.pilotName}</b></div>
            <div class="alert-card ${h.tier.color === 'ok' ? 'info' : h.tier.color === 'warn' ? 'warn' : 'critical'}">
              <b>分层依据：健康≥85 / 关注65~84 / 预警&lt;65或循环&gt;60%</b>
              <span>${h.tier.reason}</span>
            </div>
            <div class="kv"><span class="k">准入资格</span><b class="v">${h.reviewStatus === 'approved' ? '已准入' : h.reviewStatus === 'rejected' ? '已驳回' : '待审核'}</b></div>
            <div class="kv"><span class="k">平台运力池状态</span><b class="v">${h.wearRecords.platformAvailability}</b></div>
          </div>

          <div class="a-card">
            <h3 class="panel-title">② 部件损耗五维雷达图</h3>
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
              <div>${radarSvg(h.radar, 210)}</div>
              <div style="flex:1;min-width:140px">
                ${h.radar.map((r) => `<div class="kv"><span class="k">${r.label}</span><b class="v ${r.score < 70 ? 'bad' : ''}">健康 ${r.score} / 损耗 ${r.wear}%</b></div>`).join('')}
              </div>
            </div>
          </div>

          <div class="a-card">
            <div class="panel-head">
              <h3 class="panel-title">③ 电池衰减趋势曲线</h3>
              <span class="badge ${h.currentBatteryCycles > 180 ? 'warn' : 'ok'}">${h.currentBatteryCycles} / ${h.maxBatteryCycles} 次</span>
            </div>
            ${batteryCurveSvg(h.batteryCurve, h.currentBatteryCycles, h.maxBatteryCycles)}
            <div class="muted small">随循环次数增长，电芯有效容量呈非线性衰减；超 60% 寿命（180 次）将在 C 岗标黄降权。</div>
          </div>

          <div class="a-card">
            <h3 class="panel-title">④ 损耗累积记录与双端建议</h3>
            <div class="kv"><span class="k">历史总架次 / 作业天数</span><b class="v">${h.wearRecords.totalFlights} 架次 · ${h.wearRecords.opsDays} 天</b></div>
            <div class="kv"><span class="k">累计实测航程 / 历史事件</span><b class="v">${h.wearRecords.cumDistKm == null ? '暂无里程记录' : `${fmt(h.wearRecords.cumDistKm, 3)} km`} · 故障 ${h.wearRecords.faultCount} / 告警 ${h.wearRecords.alertCount}</b></div>
            ${h.wearRecords.mileageSince ? `<div class="muted small">里程自 ${new Date(h.wearRecords.mileageSince).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 起累计。</div>` : ''}
            <div class="alert-card info" style="margin-top:8px">
              <b>面向平台 · 运力池可用性</b>
              <span>${h.wearRecords.platformAvailability}</span>
            </div>
            <div class="alert-card ${h.currentBatteryCycles > 180 || h.tier.score < 85 ? 'warn' : 'info'}">
              <b>面向飞手 · 接单资格与维保建议（同步推送 B 岗）</b>
              <span>${escapeText(h.wearRecords.pilotAdvice)}</span>
            </div>
          </div>
        </div>
      `}
    `;

    content.querySelectorAll('[data-hp-pick]').forEach((b) =>
      b.addEventListener('click', async () => {
        await loadHealth(b.dataset.hpPick);
        renderBoard(document.getElementById('board-a'));
      })
    );
  }

  function renderProfitTab(content, an, resultsOnly = false) {
    const ms = an?.monthlySummary || { orders: 0, delivered: 0, settledRevenue: 0, receivable: 0, flightCost: 0, fixedShare: 0, profit: 0 };
    const cmp = aLocal.compareGranularity === 'weekly' ? (an?.compare?.weekly || []) : (an?.compare?.daily || []);
    const sm = aLocal.sensData?.sensitivity?.model;
    const elast = aLocal.sensData?.sensitivity?.elasticity || [];
    const p = state.cost?.param || {};
    const draft = { ...p, ...state.costDraft };
    const view = resultsOnly ? document.createElement('div') : content;

    view.innerHTML = `
      <div class="a-grid-3" style="margin-bottom:12px">
        <div class="a-card" id="a-monthly-result">
          <h3 class="panel-title">地区月盈利总量（当月真实累计）</h3>
          <div style="font-size:26px;font-weight:700;color:${ms.profit == null ? '#ffb020' : ms.profit >= 0 ? '#2be08a' : '#ff5a6b'};margin:6px 0">${ms.profit == null ? '成本待归期' : `¥${fmt(ms.profit, 2)}`}</div>
          <div class="kv"><span class="k">本月订单 / 已送达订单应收</span><b class="v">${ms.orders} 单 / ¥${fmt(ms.receivable, 2)}</b></div>
          <div class="kv"><span class="k">本月实收 / 已履约实收</span><b class="v">¥${fmt(ms.cashReceived, 2)} / ¥${fmt(ms.settledRevenue, 2)}</b></div>
          <div class="kv"><span class="k">已归期飞行成本（${ms.deliveredSorties ?? 0} 架次）</span><b class="v">¥${fmt(ms.flightCost, 2)}</b></div>
          ${ms.undatedSorties ? `<div class="muted small">${ms.undatedSorties} 个已送达架次缺实际到达时间，成本待归期。</div>` : ''}
          <div class="kv"><span class="k">月固定折旧参考 / 同源单次成本</span><b class="v">¥${fmt(ms.fixedShare)} / ¥${an?.perTripCost ?? 0}</b></div>
        </div>

        <div class="a-card" id="a-base-cost-result">
          <h3 class="panel-title">年总成本（¥${fmt(an?.fixedTotal || 0)}）</h3>
          <div class="chart-row">
            <div>${donutSvg(an?.costBreakdown || [{ value: 1, color: '#28d7ff' }], 104, '元')}</div>
            <div class="legend-mini">
              ${(an?.costBreakdown || []).map((c) => `<div class="legend-row"><i style="background:${c.color}"></i><span>${c.label}</span><b>¥${fmt(c.value)}</b></div>`).join('')}
            </div>
          </div>
          ${an ? `<div class="small" style="margin-top:8px">¥${fmt(an.fixedTotal)} ÷ ${fmt(an.trips)} 架次 = <b>¥${fmt(an.perTripCost, 2)}/架次</b>，供 C 岗撮合使用</div>` : ''}
          <div class="muted small">建议定价 ¥${(an?.suggestedPriceRange || [0, 0]).join('~')}/架次</div>
        </div>

        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">成本基础参数</h3>
            <button class="cmd tiny" id="a-cost-reset">还原基线</button>
          </div>
          <div class="a-form-grid" style="grid-template-columns:1fr 1fr;margin:0;gap:6px">
            <label>购机价(元)<input data-cfield="purchase_price" type="number" min="0" step="0.01" required value="${draft.purchase_price ?? 68000}"/></label>
            <label>电池单价(元)<input data-cfield="battery_price" type="number" min="0" step="1" required value="${draft.battery_price ?? 5700}"/></label>
            <label>电池循环(次)<input data-cfield="battery_cycles" type="number" min="1" step="1" required value="${draft.battery_cycles ?? 300}"/></label>
            <label>年作业架次<input data-cfield="annual_trips" type="number" min="1" step="1" required value="${draft.annual_trips ?? 180}"/></label>
            <label>飞手运维(元/年)<input data-cfield="pilot_year" type="number" min="0" step="0.01" required value="${draft.pilot_year ?? 20000}"/></label>
            <label>单次收入(元)<input data-cfield="revenue_trip" type="number" min="0" step="0.01" required value="${draft.revenue_trip ?? 260}"/></label>
          </div>
          <div class="muted small" id="a-cost-status" role="status" style="margin-top:6px">${escapeText(state.costSaveStatus)}</div>
        </div>
      </div>

      <div class="a-grid-2">
        <div class="a-card" id="a-cost-compare">
          <div class="panel-head">
            <h3 class="panel-title">盈亏预测 vs 实际数据对比</h3>
            <div style="display:flex;gap:4px">
              <button class="cmd tiny ${aLocal.compareGranularity === 'daily' ? 'pressed' : ''}" data-cgran="daily">按日</button>
              <button class="cmd tiny ${aLocal.compareGranularity === 'weekly' ? 'pressed' : ''}" data-cgran="weekly">按周</button>
            </div>
          </div>
          <div class="muted small" style="margin-bottom:4px">黄虚线为预测，蓝实线为实际。预测按年作业架次折算，按一单一架次估算。</div>
          ${an && an.revenueTrip < an.perTripCost ? `<div class="bad small">按当前成本模型，每架次预计亏损 ¥${fmt(an.perTripCost - an.revenueTrip, 2)}。</div>` : ''}
          ${cmp.some((period) => period.undatedSorties) ? '<div class="muted small">部分架次成本待归期，对应期间的实际毛利留空。</div>' : ''}
          <div class="a-grid-2" style="gap:8px">
            <div>${compareChartSvg(cmp, 'orders', 240, 130)}</div>
            <div>${compareChartSvg(cmp, 'profit', 240, 130)}</div>
          </div>
        </div>

        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">敏感性试算（仅预览）</h3>
            <span class="badge info" id="a-sens-cost">${sm ? `${fmt(sm.trips)} 架次/年 · 保本 ${sm.breakeven} 架次 · 试算 ¥${fmt(sm.perTripCost, 2)}/架次` : '暂无试算结果'}</span>
          </div>
          <div class="a-slider-row">
            <span>电池价格波动</span>
            <input type="range" id="sl-bat" min="-30" max="30" step="5" value="${aLocal.sens.batteryDeltaPct}"/>
            <b id="sl-bat-v">${aLocal.sens.batteryDeltaPct > 0 ? '+' : ''}${aLocal.sens.batteryDeltaPct}%</b>
          </div>
          <div class="a-slider-row">
            <span>日均作业架次</span>
            <input type="range" id="sl-trips" min="1" max="12" step="1" value="${aLocal.sens.dailySorties}"/>
            <b id="sl-trips-v">${aLocal.sens.dailySorties} 架次/日</b>
          </div>
          <div class="a-slider-row">
            <span>单票/单次定价</span>
            <input type="range" id="sl-price" min="120" max="480" step="10" value="${aLocal.sens.unitPrice}"/>
            <b id="sl-price-v">¥${aLocal.sens.unitPrice}</b>
          </div>
          <div id="a-sens-chart">${sensitivitySvg(elast, 420, 125)}</div>
        </div>
      </div>
    `;

    view.querySelectorAll('[data-cgran]').forEach((b) =>
      b.addEventListener('click', () => { aLocal.compareGranularity = b.dataset.cgran; renderBoard(document.getElementById('board-a')); })
    );
    if (resultsOnly) {
      for (const id of ['a-monthly-result', 'a-base-cost-result', 'a-cost-compare', 'a-sens-cost', 'a-sens-chart']) {
        content.querySelector('#' + id)?.replaceWith(view.querySelector('#' + id));
      }
      return;
    }

    view.querySelector('#a-cost-reset')?.addEventListener('click', resetCost);
    view.querySelectorAll('[data-cfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        if (state.cost?.param && inp.validity.valid) scheduleSave(inp.dataset.cfield, inp.valueAsNumber);
      });
      inp.addEventListener('change', () => { if (!inp.validity.valid) inp.reportValidity(); });
    });

    const bindSlider = (id, key, labelId, fmtFn) => {
      const elInp = content.querySelector('#' + id);
      const lbl = content.querySelector('#' + labelId);
      elInp?.addEventListener('input', async () => {
        aLocal.sens[key] = Number(elInp.value);
        if (lbl) lbl.textContent = fmtFn(aLocal.sens[key]);
        await refreshSensitivity();
        if (state.role === 'A' && aLocal.tab === 'profit' && content.isConnected) renderProfitTab(content, state.analytics, true);
      });
    };
    bindSlider('sl-bat', 'batteryDeltaPct', 'sl-bat-v', (v) => `${v > 0 ? '+' : ''}${v}%`);
    bindSlider('sl-trips', 'dailySorties', 'sl-trips-v', (v) => `${v} 架次/日`);
    bindSlider('sl-price', 'unitPrice', 'sl-price-v', (v) => `¥${v}`);
  }

  async function refreshCostView() {
    aLocal.sensData = null;
    if (state.role !== 'A' || aLocal.tab !== 'profit') return;
    const content = document.getElementById('board-a')?.querySelector('#a-content');
    if (!content) return;
    renderProfitTab(content, state.analytics, true);
    await refreshSensitivity();
    if (state.role === 'A' && aLocal.tab === 'profit' && content.isConnected) renderProfitTab(content, state.analytics, true);
  }

  return {
    renderBoard,
    refreshCostView,
    refreshLive,
    loadMonitor,
    loadHealth,
    openDeviceFormModal,
  };
}
