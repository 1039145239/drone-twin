/**
 * D 岗 · 平台运营总控工作台（D1 运营总览 + 1/6 实时3D小窗、D2 回单批量结算、D3 日报对账导出与审计留痕）
 */
import { fmt, donutSvg } from './roleA.js';
import { renderFarmerAuditSection, bindFarmerAuditEvents } from './farmerAudit.js';

function reportText(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function funnelSvg(items = []) {
  if (!items.length) return '';
  const maxVal = Math.max(1, ...items.map((x) => Number(x.count || 0)));
  const colors = ['#28d7ff', '#38bdf8', '#2be08a', '#facc15', '#a78bfa'];
  return items
    .map((it, idx) => {
      const pct = Math.max(6, Math.round((Number(it.count || 0) / maxVal) * 100));
      const conv = idx === 0 ? '100%' : `${Math.round((Number(it.count || 0) / Math.max(1, Number(items[0].count || 0))) * 100)}%`;
      return `
        <div class="d-funnel-row">
          <span class="d-funnel-lbl">${it.label}</span>
          <div class="d-funnel-track">
            <div class="d-funnel-fill" style="width:${it.count > 0 ? pct : 0}%;background:${colors[idx % colors.length]}"></div>
          </div>
          <b class="d-funnel-val">${it.count} <small class="muted">(${conv})</small></b>
        </div>
      `;
    })
    .join('');
}

function hourlyChartSvg(hourly = [], w = 420, h = 132) {
  if (!hourly.length) return '';
  const maxV = Math.max(2, ...hourly.map((x) => Number(x.orders || 0)));
  const padL = 24, padR = 8, padT = 12, padB = 20;
  const cw = w - padL - padR, ch = h - padT - padB;
  const step = cw / hourly.length;
  const bw = Math.max(4, step * 0.62);

  const bars = hourly.map((it, i) => {
    const bh = (Number(it.orders || 0) / maxV) * ch;
    const x = padL + i * step + (step - bw) / 2;
    const y = padT + ch - bh;
    const dh = (Number(it.delivered || 0) / maxV) * ch;
    return `
      <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="rgba(40,215,255,0.45)"><title>${it.label} 下单${it.orders} 送达${it.delivered}</title></rect>
      ${dh > 0 ? `<rect x="${x.toFixed(1)}" y="${(padT + ch - dh).toFixed(1)}" width="${bw.toFixed(1)}" height="${dh.toFixed(1)}" rx="2" fill="#2be08a"/>` : ''}
      ${i % 4 === 0 ? `<text x="${(x + bw / 2).toFixed(1)}" y="${h - 5}" text-anchor="middle" fill="#7f93a6" font-size="9">${String(it.hour).padStart(2, '0')}h</text>` : ''}
    `;
  }).join('');

  return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}">
    <line x1="${padL}" y1="${padT + ch}" x2="${w - padR}" y2="${padT + ch}" stroke="rgba(120,170,210,0.22)"/>
    ${bars}
  </svg>`;
}

function trend7dSvg(days = [], w = 440, h = 152) {
  if (!days.length) return '';
  const padL = 28, padR = 12, padT = 18, padB = 24;
  const cw = w - padL - padR, ch = h - padT - padB;
  const maxV = Math.max(2, ...days.flatMap((d) => [d.orders || 0, d.delivered || 0, d.settled || 0]));
  const xFor = (i) => padL + (i / Math.max(1, days.length - 1)) * cw;
  const yFor = (v) => padT + (1 - Number(v || 0) / maxV) * ch;

  const line = (key, color) => {
    const pts = days.map((d, i) => `${xFor(i).toFixed(1)},${yFor(d[key]).toFixed(1)}`).join(' ');
    const dots = days.map((d, i) => `<circle cx="${xFor(i).toFixed(1)}" cy="${yFor(d[key]).toFixed(1)}" r="2.8" fill="${color}"/>`).join('');
    return `<polyline fill="none" stroke="${color}" stroke-width="2" points="${pts}"/>${dots}`;
  };

  return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}">
    <line x1="${padL}" y1="${padT + ch}" x2="${w - padR}" y2="${padT + ch}" stroke="rgba(120,170,210,0.22)"/>
    ${line('orders', '#28d7ff')}
    ${line('delivered', '#2be08a')}
    ${line('settled', '#ffb020')}
    ${days.map((d, i) => `<text x="${xFor(i).toFixed(1)}" y="${h - 6}" text-anchor="middle" fill="#849bb0" font-size="9">${d.label}</text>`).join('')}
  </svg>`;
}

export function createRoleDController({ state, refreshSnapshot, drawAll }) {
  const dLocal = {
    tab: 'd1', // 'd1' | 'd2' | 'd3' | 'zones' | 'farmers'
    animateTab: false,
    d1: null,
    d2: null,
    d3: null,
    farmers: null,
    farmerFilter: 'all',
    d2Filter: 'all',
    selectedOrderIds: new Set(),
    activeD2OrderId: null,
    exportType: 'daily',
    exportFrom: '',
    exportTo: '',
    exportPreview: null,
    settling: false,
    camPreset: 'overview',
    toastMsg: '',
  };
  const tabRequests = new Map();
  let rendered = null;
  let refreshing = false;
  let lastRequestAt = 0;
  let syncLabel = '等待同步';

  let lastMirrorAt = 0;
  window.__d3dMirrorCb = (webglCanvas) => {
    if (state.role !== 'D' || dLocal.tab !== 'd1') return;
    const now = performance.now();
    if (now - lastMirrorAt < 110) return;
    lastMirrorAt = now;
    const mini = document.getElementById('d-mini-canvas');
    if (!mini || !webglCanvas || !webglCanvas.width || !webglCanvas.height) return;
    const targetW = Math.max(240, Math.round((mini.clientWidth || 256) * 1.5));
    const targetH = Math.max(120, Math.round((mini.clientHeight || 136) * 1.5));
    if (mini.width !== targetW || mini.height !== targetH) {
      mini.width = targetW;
      mini.height = targetH;
    }
    const ctx = mini.getContext('2d');
    if (ctx) {
      const srcRatio = webglCanvas.width / webglCanvas.height;
      const dstRatio = mini.width / mini.height;
      let sx = 0, sy = 0, sw = webglCanvas.width, sh = webglCanvas.height;
      if (srcRatio > dstRatio) {
        sw = sh * dstRatio;
        sx = (webglCanvas.width - sw) * 0.5;
      } else {
        sh = sw / dstRatio;
        sy = (webglCanvas.height - sh) * 0.5;
      }
      ctx.drawImage(webglCanvas, sx, sy, sw, sh, 0, 0, mini.width, mini.height);
    }
  };

  function showNotice(msg) {
    dLocal.toastMsg = msg;
    const el = document.getElementById('d-notice');
    if (el) {
      el.textContent = msg;
      el.classList.add('on');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('on'), 2800);
    }
  }

  function loadTabData(tab = dLocal.tab) {
    const filter = dLocal.d2Filter;
    const url = {
      d1: '/api/d/d1-overview',
      d2: `/api/d/d2-workbench?filter=${encodeURIComponent(filter)}`,
      d3: '/api/d/d3-reconcile',
      farmers: '/api/admin/farmers',
    }[tab];
    if (!url) return Promise.resolve(true);
    if (tabRequests.has(url)) return tabRequests.get(url);

    const request = (async () => {
      try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(4500) });
        const data = await response.json();
        if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
        if (tab === 'd2' && filter !== dLocal.d2Filter) return false;
        if (JSON.stringify(dLocal[tab]) === JSON.stringify(data)) return true;
        dLocal[tab] = data;
        if (tab === 'd2') {
          const validIds = new Set(data.items.map((x) => x.id));
          if (!validIds.has(dLocal.activeD2OrderId)) dLocal.activeD2OrderId = data.items[0]?.id ?? null;
          for (const id of dLocal.selectedOrderIds) {
            if (!validIds.has(id)) dLocal.selectedOrderIds.delete(id);
          }
        }
        return true;
      } catch {
        return false;
      } finally {
        tabRequests.delete(url);
      }
    })();
    tabRequests.set(url, request);
    return request;
  }

  async function loadDashboardData(tab = dLocal.tab) {
    const requests = [loadTabData('d1'), loadTabData('farmers')];
    if (tab !== 'd1' && tab !== 'farmers') requests.push(loadTabData(tab));
    const ok = (await Promise.all(requests)).every(Boolean);
    if (tab === dLocal.tab) {
      syncLabel = ok ? `已同步 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` : '同步中断，正在重试';
      const status = document.getElementById('d-sync-state');
      if (status) status.textContent = syncLabel;
    }
    return ok;
  }

  function viewState() {
    const snap = state.snapshot || {};
    const zones = snap.noflyZones || [];
    return {
      tab: dLocal.tab, overview: dLocal.d1, activeData: dLocal[dLocal.tab],
      farmersPending: dLocal.farmers?.counts?.pending ?? 0,
      moving: snap.moving ?? 0, zoneCount: zones.filter((zone) => zone.active).length,
      zones: dLocal.tab === 'zones' ? JSON.stringify(zones) : null,
    };
  }

  async function refreshLive(immediate = false) {
    const now = Date.now();
    if (state.role !== 'D' || dLocal.settling || refreshing || (!immediate && now - lastRequestAt < 1800)) return;
    lastRequestAt = now;
    refreshing = true;
    try {
      await loadDashboardData();
      if (state.role !== 'D' || dLocal.settling) return;
      const next = viewState();
      const boardD = document.getElementById('board-d');
      if (!boardD || !Object.keys(next).some((key) => next[key] !== rendered?.[key])) return;
      if (next.tab === 'd3' && rendered?.tab === 'd3' && document.activeElement?.matches('#d-exp-from, #d-exp-to, #d-exp-type')) {
        if (next.activeData !== rendered.activeData) renderD3Tab(boardD.querySelector('#d-tab-content'), true);
        const metrics = boardD.querySelector('.d-footer-metrics');
        if (metrics) metrics.innerHTML = footerMetrics(next.overview);
        const d2Tab = boardD.querySelector('[data-dtab="d2"]');
        if (d2Tab) d2Tab.textContent = d2TabLabel(next.overview);
        const zonesTab = boardD.querySelector('[data-dtab="zones"]');
        if (zonesTab) zonesTab.textContent = `④ 空域管控 (${next.zoneCount})`;
        rendered = next;
      } else if (Date.now() >= (state.uiLockUntil ?? 0)) {
        renderBoard(boardD);
      }
    } finally {
      refreshing = false;
    }
  }

  setInterval(refreshLive, 2000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshLive(true);
  });
  window.addEventListener('focus', () => refreshLive(true));
  window.addEventListener('pageshow', () => refreshLive(true));
  window.addEventListener('twin:nfz-done', () => {
    refreshSnapshot?.().then(() => renderBoard(document.getElementById('board-d')));
  });

  function d2TabLabel(overview) {
    const pendingCount = overview?.level1?.pendingSettleCount;
    return `② D2 回单结算${pendingCount ? ` (${pendingCount})` : ''}`;
  }

  function footerMetrics(overview) {
    const l1 = overview?.level1;
    return `
      <span>今日单量 <b>${l1?.ordersToday ?? 0}</b></span>
      <span>今日送达 <b>${l1?.deliveredToday ?? 0}</b></span>
      <span>待回单 <b>${l1?.pendingSettleCount ?? 0}</b>（¥${fmt(l1?.pendingSettleAmount ?? 0, 2)}）</span>
      <span>累计净实收 <b>¥${fmt(overview?.level2?.totalSettledAmountAll ?? 0, 2)}</b></span>
      <span>当前在飞 <b>${state.snapshot?.moving ?? 0} 架次</b></span>`;
  }

  function renderBoard(boardD) {
    if (!boardD) return;
    const scrollTop = boardD.querySelector('#d-tab-content')?.scrollTop ?? 0;
    const snap = state.snapshot || {};
    const d1 = dLocal.d1;

    boardD.innerHTML = `
      <div class="a-head">
        <div>
          <div style="font-size:15px;font-weight:700;color:#eaf6ff">D 岗 · 平台运营与财务总控台</div>
          <div class="muted" style="font-size:11px">全指标由 MySQL（delivery_order / settlement / event_log / audit_log / cost_param）实时累计，与 A 岗同源核算</div>
        </div>
        <div class="a-nav" id="d-nav">
          <button class="${dLocal.tab === 'd1' ? 'on' : ''}" data-dtab="d1">① D1 运营总览</button>
          <button class="${dLocal.tab === 'd2' ? 'on' : ''}" data-dtab="d2">${d2TabLabel(d1)}</button>
          <button class="${dLocal.tab === 'd3' ? 'on' : ''}" data-dtab="d3">③ D3 日报与对账</button>
          <button class="${dLocal.tab === 'zones' ? 'on' : ''}" data-dtab="zones">④ 空域管控 (${(snap.noflyZones || []).filter((z) => z.active).length})</button>
          <button class="${dLocal.tab === 'farmers' ? 'on' : ''}" data-dtab="farmers">⑤ 实名审核${dLocal.farmers?.counts?.pending ? ` (${dLocal.farmers.counts.pending}待审)` : ''}</button>
          <span id="d-sync-state" class="muted small" style="align-self:center;margin-left:4px">${syncLabel}</span>
        </div>
      </div>
      <div class="d-notice" id="d-notice"></div>
      <div id="d-tab-content" style="flex:1;overflow-y:auto;padding-bottom:8px"></div>
      <div class="d-footer-bar">
        <div class="d-footer-metrics">${footerMetrics(d1)}</div>
      </div>
    `;

    boardD.querySelectorAll('[data-dtab]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (dLocal.tab !== b.dataset.dtab) dLocal.animateTab = true;
        dLocal.tab = b.dataset.dtab;
        await loadDashboardData();
        renderBoard(boardD);
      })
    );

    const content = boardD.querySelector('#d-tab-content');
    if (dLocal.animateTab && content) {
      content.classList.add('tab-entering');
      dLocal.animateTab = false;
    }
    if (dLocal.tab === 'd1') renderD1Tab(content);
    else if (dLocal.tab === 'd2') renderD2Tab(content, boardD);
    else if (dLocal.tab === 'd3') renderD3Tab(content);
    else if (dLocal.tab === 'farmers') renderFarmersTab(content, boardD);
    else renderZonesTab(content, snap);
    content.scrollTop = scrollTop;
    rendered = viewState();
  }

  function renderD1Tab(content) {
    const d = dLocal.d1;
    if (!d) {
      content.innerHTML = '<div class="a-card"><span class="muted">正在从数据库加载 D1 实时运营指标…</span></div>';
      return;
    }
    const { level1: l1, level2: l2, funnel, hourly, topRoutes, settlementProgress: sp, pendingStructure, alerts, pendingQueue, conclusion } = d;

    content.innerHTML = `
      <div class="d-d1-top">
        <div class="d-d1-kpis">
          <div class="d-kpis4" style="margin-bottom:8px">
            <div class="a-kpi"><span>今日订单（三级主标）</span><b>${l1.ordersToday} 单</b><small>实时自增累计</small></div>
            <div class="a-kpi"><span>今日送达</span><b class="ok">${l1.deliveredToday} 单</b><small>已完成飞行配送</small></div>
            <div class="a-kpi"><span>准时率</span><b class="${l1.onTimeRate == null ? 'muted' : 'ok'}">${l1.onTimeRate == null ? '—' : `${l1.onTimeRate}%`}</b><small>${l1.onTimeSamples ? `今日送达有效样本 ${l1.onTimeSamples} 单` : '暂无有效送达样本'}${l1.undatedDelivered ? ` · ${l1.undatedDelivered} 单缺送达时间` : ''}</small></div>
            <div class="a-kpi"><span>待回单核销</span><b class="${l1.pendingSettleCount > 0 ? 'warn' : 'ok'}">${l1.pendingSettleCount} 笔</b><small>待结 ¥${fmt(l1.pendingSettleAmount, 2)}</small></div>
          </div>
          <div class="d-kpis4">
            <div class="a-kpi"><span>本月总单量 / 送达</span><b style="font-size:15px">${l2.monthOrders} / ${l2.monthDelivered} 单</b><small>当月真实订单</small></div>
            <div class="a-kpi"><span>本月净实收 / 本月订单待结</span><b class="ok" style="font-size:15px">¥${fmt(l2.monthCashReceived, 2)} / ¥${fmt(l2.monthPendingAmount, 2)}</b><small>收款与退款按各自入账日期</small></div>
            <div class="a-kpi"><span>单票均价 / 成本 / 毛利</span><b class="${l2.perTripProfit >= 0 ? 'ok' : 'bad'}" style="font-size:14px">¥${l2.avgTicketPrice} / ¥${l2.perTripCost} / ¥${l2.perTripProfit}</b><small>与 A 岗 cost_param 同源</small></div>
            <div class="a-kpi"><span>当前机队利用率</span><b style="font-size:15px">${l2.fleetUtilizationPct}%</b><small>在飞架次 / 总机队</small></div>
          </div>
        </div>
        <div class="d-mini-scene">
          <div class="d-mini-head">
            <span>📡 1/6 场景缩略预览</span>
            <span class="badge info">D岗以2D指标为主</span>
          </div>
          <canvas id="d-mini-canvas"></canvas>
          <div class="d-mini-cams">
            ${[['overview', '全村俯瞰'], ['routes', '骨干航线'], ['hub', '场镇枢纽'], ['alert', '告警特写']].map(([p, lbl]) => `
              <button class="cmd tiny ${dLocal.camPreset === p ? 'pressed' : ''}" data-dcam="${p}">${lbl}</button>
            `).join('')}
          </div>
        </div>
      </div>

      <div class="a-grid-3" style="margin-top:10px">
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">订单履约漏斗（全链路定位）</h3><span class="muted small">实时环节分布</span></div>
          ${funnelSvg(funnel)}
        </div>
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">今日 24h 分时订单柱图</h3><span class="muted small">蓝：下单 · 绿：送达</span></div>
          ${hourlyChartSvg(hourly)}
        </div>
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">线路 Top 5 排行榜</h3><span class="muted small">单量与结算额</span></div>
          ${topRoutes.length ? topRoutes.map((r, i) => `
            <div class="kv"><span class="k">${i + 1}. ${r.route}</span><b class="v">${r.orders}单 · ¥${fmt(r.settledAmount)}</b></div>
          `).join('') : '<div class="muted small">暂无航线运行记录</div>'}
        </div>
      </div>

      <div class="a-grid-2" style="margin-top:10px">
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">结算进度 / 待结结构 / 实时告警 (${alerts.length})</h3><span class="badge ${alerts.length ? 'warn' : 'ok'}">${sp.ratePct}% 已结</span></div>
          <div class="chart-row" style="margin-bottom:8px">
            <div>${donutSvg([{ value: sp.settledCount, color: '#2be08a' }, { value: sp.pendingCount, color: '#ffb020' }], 98, '笔')}</div>
            <div style="flex:1">
              <div class="kv"><span class="k">已结算 / 待结笔数</span><b class="v">${sp.settledCount} 笔 / ${sp.pendingCount} 笔</b></div>
              ${pendingStructure.map((b) => `<div class="kv"><span class="k">待结区间 ${b.label}</span><b class="v">${b.count} 笔 (¥${fmt(b.amount)})</b></div>`).join('')}
            </div>
          </div>
          <div class="muted small" style="margin-bottom:4px">实时异常与超时记录</div>
          ${alerts.length ? alerts.slice(0, 4).map((a) => `
            <div class="alert-card ${a.level === 'bad' ? 'bad' : 'warn'}" style="margin-bottom:4px;padding:6px 8px">
              <b>${a.title}</b><span>${a.detail || ''}</span>
            </div>
          `).join('') : '<div class="muted small">今日暂无超时、低电、弃单或冲突告警</div>'}
        </div>

        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">今日待回单队列 (${pendingQueue.length})</h3>
            <button class="ctrl small go" id="d1-goto-d2">去结算 →</button>
          </div>
          <div class="a-status-banner ok" style="margin-bottom:8px">
            <b>今日运营结论：</b><span>${conclusion}</span>
          </div>
          ${pendingQueue.length ? pendingQueue.slice(0, 5).map((o) => `
            <div class="order" style="justify-content:space-between">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
                <input type="checkbox" class="d1-pick" value="${o.id}" ${dLocal.selectedOrderIds.has(o.id) ? 'checked' : ''}/>
                <b>${o.id}</b>
                <span class="muted">${o.route} · ${o.weightKg}kg${o.sortieCount > 1 ? ` · ${o.sortieCount} 架次合运` : ''}</span>
              </label>
              <b style="color:#ffd27a">¥${fmt(o.amount, 2)}</b>
            </div>
          `).join('') : '<div class="muted small">当前无待核销回单，已完成送达的订单将自动出现在此队列。</div>'}
        </div>
      </div>
    `;

    content.querySelectorAll('[data-dcam]').forEach((b) =>
      b.addEventListener('click', () => {
        dLocal.camPreset = b.dataset.dcam;
        window.dispatchEvent(new CustomEvent('twin:camera-preset', { detail: { preset: b.dataset.dcam } }));
        content.querySelectorAll('[data-dcam]').forEach((x) => x.classList.toggle('pressed', x === b));
      })
    );
    content.querySelectorAll('.d1-pick').forEach((cb) =>
      cb.addEventListener('change', () => {
        if (cb.checked) dLocal.selectedOrderIds.add(cb.value);
        else dLocal.selectedOrderIds.delete(cb.value);
      })
    );
    content.querySelector('#d1-goto-d2')?.addEventListener('click', async () => {
      dLocal.tab = 'd2';
      await loadDashboardData();
      renderBoard(document.getElementById('board-d'));
    });
  }

  function renderD2Tab(content, boardD) {
    const d2 = dLocal.d2;
    if (!d2) {
      content.innerHTML = '<div class="a-card"><span class="muted">正在加载 D2 回单结算台…</span></div>';
      return;
    }
    const items = d2.items || [];
    const checkedItems = items.filter((x) => dLocal.selectedOrderIds.has(x.id));
    const checkedSum = checkedItems.reduce((s, x) => s + Number(x.amount || 0), 0);
    const remainPending = Math.max(0, d2.pendingTotalCount - checkedItems.length);
    const activeItem = items.find((x) => x.id === dLocal.activeD2OrderId) || checkedItems[0] || items[0] || null;

    const pctDone = d2.todaySettledCount + d2.pendingTotalCount > 0
      ? Math.round((d2.todaySettledCount / (d2.todaySettledCount + d2.pendingTotalCount)) * 100)
      : 100;

    content.innerHTML = `
      <div class="d-kpis3" style="margin-bottom:10px">
        <div class="a-kpi"><span>本批勾选结算金额 (${checkedItems.length} 笔)</span><b>¥${fmt(checkedSum, 2)}</b><small>全量待结总额 ¥${fmt(d2.pendingTotalAmount, 2)}</small></div>
        <div class="a-kpi"><span>结算后剩余待回单</span><b class="${remainPending > 0 ? 'warn' : 'ok'}">${remainPending} 笔</b><small>当前待结共 ${d2.pendingTotalCount} 笔</small></div>
        <div class="a-kpi"><span>今日结清笔数 / 净实收</span><b class="ok">${d2.todaySettledCount} 笔 · ¥${fmt(d2.todayCashReceived, 2)}</b><small>今日退款 ¥${fmt(d2.todayRefundedAmount, 2)}</small></div>
      </div>

      <div class="a-grid-2" style="margin-bottom:10px">
        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">01 待回单队列 (${items.length})</h3>
            <div style="display:flex;gap:4px;align-items:center">
              ${[['all', '全部'], ['heavy', '超重'], ['alert', '异常'], ['today', '今日']].map(([k, lbl]) => `
                <button class="cmd tiny ${dLocal.d2Filter === k ? 'pressed' : ''}" data-d2f="${k}">${lbl}</button>
              `).join('')}
              <button class="cmd tiny" id="d2-select-all">${checkedItems.length === items.length && items.length ? '全不选' : '全选'}</button>
            </div>
          </div>
          ${items.length ? items.map((x) => `
            <div class="order ${activeItem?.id === x.id ? 'd2-active-row' : ''}" data-d2-row="${x.id}" style="justify-content:space-between;cursor:pointer">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer" onclick="event.stopPropagation()">
                <input type="checkbox" class="d2-cb" value="${x.id}" ${dLocal.selectedOrderIds.has(x.id) ? 'checked' : ''}/>
                <b>${x.id}</b>
                <span class="badge ${x.source === 'd_live' ? 'info' : 'ok'}">${x.source === 'd_live' ? 'D直播' : '小程序'}</span>
                <span class="muted">${x.route} · ${x.weightKg}kg · ${x.km}km${x.sortieCount > 1 ? ` · ${x.sortieCount} 架次合运` : ''}</span>
              </label>
              <b style="color:#ffd27a">¥${fmt(x.amount, 2)}</b>
            </div>
          `).join('') : '<div class="muted small">当前筛选下暂无待核销回单。</div>'}
        </div>

        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">02 结算单明细 & 03 费用构成</h3>
            <span class="muted small">${activeItem ? activeItem.id : '未选中订单'}</span>
          </div>
          ${activeItem ? (() => {
            const tot = Math.max(1, activeItem.quote);
            const pBase = Math.round((activeItem.baseFee / tot) * 100);
            const pWeight = Math.round((activeItem.weightFee / tot) * 100);
            const pDist = Math.max(0, 100 - pBase - pWeight);
            return `
              <div class="kv"><span class="k">航段 / 服务类型</span><b class="v">${activeItem.route} (${activeItem.serviceType})</b></div>
              <div class="kv"><span class="k">公开核算公式</span><b class="v" style="font-size:11px;color:#8ceaff">${activeItem.formulaText}</b></div>
              ${activeItem.received > 0 ? `<div class="kv"><span class="k">已收 / 待结</span><b class="v">¥${fmt(activeItem.received, 2)} / ¥${fmt(activeItem.amount, 2)}</b></div>` : ''}
              <div class="kv"><span class="k">基础出勤 / 超重费 / 里程费</span><b class="v">¥${activeItem.baseFee} / ¥${activeItem.weightFee} / ¥${activeItem.distFee}</b></div>
              ${activeItem.urgentFee ? `<div class="kv"><span class="k">加急服务费</span><b class="v">¥${activeItem.urgentFee}</b></div>` : ''}
              <div class="d-fee-bar" title="基础 / 重量 / 里程费用占比">
                <i style="width:${pBase}%;background:#28d7ff"></i>
                <i style="width:${pWeight}%;background:#ffb020"></i>
                <i style="width:${pDist}%;background:#2be08a"></i>
              </div>
              <div class="muted small" style="margin:6px 0 10px">蓝：基础 ¥${activeItem.baseFee} · 黄：重量/面积 ¥${activeItem.weightFee} · 绿：里程/加急 ¥${(activeItem.distFee + activeItem.urgentFee).toFixed(1)}</div>
            `;
          })() : '<div class="muted small" style="margin-bottom:10px">请在左侧勾选或点击一笔待回单查看计算公式与费用拆分。</div>'}
          <button class="ctrl go" style="width:100%" id="d2-settle-btn" ${checkedItems.length ? '' : 'disabled'}>
            ${checkedItems.length ? `✓ 确认结算 ${checkedItems.length} 笔 · ¥${fmt(checkedSum, 2)}` : '请先在左侧勾选待结算回单'}
          </button>
        </div>
      </div>

      <div class="a-grid-3">
        <div class="a-card">
          <h3 class="panel-title">04 今日结算进度 (${pctDone}%)</h3>
          <div class="d-funnel-track" style="margin:8px 0"><div class="d-funnel-fill" style="width:${pctDone}%;background:#2be08a"></div></div>
          <div class="kv"><span class="k">今日已结 / 剩余待结</span><b class="v">${d2.todaySettledCount} 笔 / ${d2.pendingTotalCount} 笔</b></div>
        </div>
        <div class="a-card">
          <h3 class="panel-title">05 结算规则公示</h3>
          <div class="muted small" style="line-height:1.7"><b>公式：</b>${d2.pricingRule.formula}<br/>${d2.pricingRule.notes}</div>
        </div>
        <div class="a-card">
          <div class="panel-head">
            <h3 class="panel-title">06 最近资金流水 (${(d2.recentSettlements || []).length})</h3>
            <a class="cmd tiny" href="/api/d/export?type=settlement" download style="text-decoration:none">导出 CSV</a>
          </div>
          <div style="max-height:150px;overflow-y:auto">
            ${(d2.recentSettlements || []).length ? (d2.recentSettlements || []).slice(0, 8).map((s) => `
              <div class="kv">
                <div><span class="k">${reportText(s.orderId)} · ${reportText(s.route)}</span>
                  <div class="muted small">${reportText(s.flowLabel)} · ${reportText(s.statusLabel)} · 操作人 ${reportText(s.actor || '未记录')} · 批次 ${reportText(s.batchId || '未记录')}</div>
                </div>
                <b class="v ${s.amount < 0 ? 'warn' : 'ok'}">${s.amount < 0 ? '−' : ''}¥${fmt(Math.abs(s.amount), 2)}</b>
              </div>
            `).join('') : '<div class="muted small">暂无已结算流水</div>'}
          </div>
        </div>
      </div>
      ${d2.partialOrders?.length ? `
        <div class="a-card">
          <h3 class="panel-title">合运部分取消 · 待核对（${d2.partialOrders.length}）</h3>
          ${d2.partialOrders.slice(0, 12).map((order) => `
            <div class="kv"><span class="k">${order.id} · ${order.route}</span>
              <b class="v warn">送达 ${order.deliveredCount}/${order.sortieCount} · 取消 ${order.cancelledCount} 架次 · 已收 ¥${fmt(order.received, 2)}</b>
            </div>`).join('')}
        </div>` : ''}
    `;

    content.querySelectorAll('[data-d2f]').forEach((b) =>
      b.addEventListener('click', async () => {
        dLocal.d2Filter = b.dataset.d2f;
        await loadTabData('d2');
        renderBoard(boardD);
      })
    );
    content.querySelector('#d2-select-all')?.addEventListener('click', () => {
      if (checkedItems.length === items.length && items.length) dLocal.selectedOrderIds.clear();
      else items.forEach((x) => dLocal.selectedOrderIds.add(x.id));
      renderBoard(boardD);
    });
    content.querySelectorAll('.d2-cb').forEach((cb) =>
      cb.addEventListener('change', () => {
        if (cb.checked) {
          dLocal.selectedOrderIds.add(cb.value);
          dLocal.activeD2OrderId = cb.value;
        } else {
          dLocal.selectedOrderIds.delete(cb.value);
        }
        renderBoard(boardD);
      })
    );
    content.querySelectorAll('[data-d2-row]').forEach((row) =>
      row.addEventListener('click', () => {
        dLocal.activeD2OrderId = row.dataset.d2Row;
        renderBoard(boardD);
      })
    );
    content.querySelector('#d2-settle-btn')?.addEventListener('click', async () => {
      const ids = [...dLocal.selectedOrderIds];
      if (!ids.length || dLocal.settling) return;
      dLocal.settling = true;
      try {
        const r = await fetch('/api/d/settle-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderIds: ids, actor: 'D岗财务' }),
        }).then((x) => x.json());
        if (r.error) throw new Error(r.error);
        dLocal.selectedOrderIds.clear();
        await Promise.all([loadTabData('d2'), loadTabData('d1'), loadTabData('d3'), refreshSnapshot()]);
        renderBoard(boardD);
        showNotice(`✓ 批次 ${r.batchId} 结算完成：${r.count} 笔，合计 ¥${fmt(r.totalAmount, 2)}（已写入 audit_log）`);
      } catch (error) {
        await Promise.all([loadTabData('d2'), loadTabData('d1')]);
        renderBoard(boardD);
        showNotice('结算失败：' + error.message);
      } finally {
        dLocal.settling = false;
      }
    });
  }

  function renderD3Tab(content, liveOnly = false) {
    const d3 = dLocal.d3;
    if (!d3) {
      content.innerHTML = '<div class="a-card"><span class="muted">正在加载 D3 日报对账与审计日志…</span></div>';
      return;
    }
    const rc = d3.reconcile;
    const maxAnom = Math.max(1, ...(d3.anomalyBreakdown || []).map((x) => x.count));

    const html = `
      <div class="a-grid-2" style="margin-bottom:10px" data-d3-live="reconcile">
        <div class="a-card">
          <h3 class="panel-title">01 本月对账 & 02 成本与收入</h3>
          <div class="kv"><span class="k">本月订单 / 已送达订单应收</span><b class="v">${rc.orders} 单 / ¥${fmt(rc.totalReceivable, 2)}</b></div>
          <div class="kv"><span class="k">本月净实收 / 已履约实收</span><b class="v">¥${fmt(rc.cashReceived, 2)} / ¥${fmt(rc.settledRevenue, 2)}</b></div>
          <div class="kv"><span class="k">本月收款 / 退款</span><b class="v">¥${fmt(rc.grossReceived, 2)} / ¥${fmt(rc.refundedAmount, 2)}</b></div>
          <div class="kv"><span class="k">本月订单待结余额</span><b class="v ${rc.pendingGap > 0 ? 'warn' : ''}">¥${fmt(rc.pendingGap, 2)}</b></div>
          ${rc.unfulfilledReceipts > 0 ? `<div class="kv"><span class="k">未履约实收待核对</span><b class="v warn">¥${fmt(rc.unfulfilledReceipts, 2)}</b></div>` : ''}
          <div class="kv"><span class="k">单票均价 / 同源单次成本</span><b class="v">¥${rc.avgTicketPrice} / ¥${rc.perTripCost}</b></div>
          <div class="kv"><span class="k">单票毛利 / 保本架次 / 机队利用率</span><b class="v ${rc.perTripProfit >= 0 ? '' : 'bad'}">¥${rc.perTripProfit} / ${rc.breakeven} 架次 / ${rc.utilizationPct}%</b></div>
        </div>
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">04 近 7 日三线趋势（蓝下单 · 绿送达 · 黄结算）</h3><span class="muted small">真实按日聚合</span></div>
          ${trend7dSvg(d3.trend7d)}
        </div>
      </div>

      <div class="a-grid-2" style="margin-bottom:10px" data-d3-live="routes">
        <div class="a-card">
          <h3 class="panel-title">03 今日异常构成（event_log 实时聚合）</h3>
          ${(d3.anomalyBreakdown || []).map((a) => `
            <div class="d-funnel-row">
              <span class="d-funnel-lbl" style="width:105px">${a.label}</span>
              <div class="d-funnel-track"><div class="d-funnel-fill" style="width:${a.count ? Math.round((a.count / maxAnom) * 100) : 0}%;background:${a.color}"></div></div>
              <b class="d-funnel-val">${a.count} 次</b>
            </div>
          `).join('')}
        </div>
        <div class="a-card">
          <h3 class="panel-title">05 线路日报明细 (${(d3.routeDaily || []).length})</h3>
          <div style="max-height:165px;overflow-y:auto">
            <table class="wb-table">
              <thead><tr><th>航线</th><th>单量</th><th>送达</th><th>已结</th><th>结算额</th><th>准点率</th></tr></thead>
              <tbody>
                ${(d3.routeDaily || []).length ? d3.routeDaily.map((r) => `
                  <tr><td>${r.route}</td><td>${r.orders}</td><td>${r.delivered}</td><td>${r.settledCount}</td><td>¥${fmt(r.settledAmount, 2)}</td><td>${r.onTimeRate == null ? '—' : `${r.onTimeRate}%（${r.onTimeSamples} 单）`}</td></tr>
                `).join('') : '<tr><td colspan="6" class="muted">暂无线路日报数据</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="a-grid-2">
        <div class="a-card">
          <div class="panel-head"><h3 class="panel-title">06 导出中心（上限 2000 行显式提示）</h3></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
            <select id="d-exp-type" class="ctrl small" style="padding:5px 8px">
              <option value="daily" ${dLocal.exportType === 'daily' ? 'selected' : ''}>运营日报</option>
              <option value="settlement" ${dLocal.exportType === 'settlement' ? 'selected' : ''}>资金流水</option>
            </select>
            <input type="date" id="d-exp-from" class="ctrl small" value="${dLocal.exportFrom}" title="开始日期"/>
            <input type="date" id="d-exp-to" class="ctrl small" value="${dLocal.exportTo}" title="结束日期"/>
            <button class="ctrl small" id="d-exp-preview">预览报表</button>
            <button class="ctrl small go" id="d-exp-download">导出 CSV</button>
          </div>
          ${dLocal.exportPreview ? `
            <div class="a-status-banner ${dLocal.exportPreview.capped ? 'warn' : 'ok'}" style="margin-bottom:6px;padding:6px 10px">
              <b>导出口径提示：</b><span>${dLocal.exportPreview.notice}（总计 ${dLocal.exportPreview.totalRows} 行）</span>
            </div>
            <div style="max-height:130px;overflow:auto">
              <table class="wb-table">
                <thead><tr>${dLocal.exportPreview.headers.map((h) => `<th>${reportText(h)}</th>`).join('')}</tr></thead>
                <tbody>
                  ${(dLocal.exportPreview.rows || []).slice(0, 6).map((rw) => `<tr>${rw.map((c) => `<td>${reportText(c)}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${dLocal.exportPreview.headers.length}" class="muted">无匹配记录</td></tr>`}
                </tbody>
              </table>
            </div>
          ` : '<div class="muted small">选择报表类型与日期范围后可先「预览报表」或直接「导出 CSV」，所有导出动作均记入审计日志。</div>'}
        </div>

        <div class="a-card" data-d3-live="audit">
          <div class="panel-head"><h3 class="panel-title">07 全局审计留痕（audit_log）</h3><span class="muted small">最新 ${(d3.auditLogs || []).length} 条</span></div>
          <div style="max-height:190px;overflow-y:auto">
            <table class="wb-table">
              <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>批次号</th><th>摘要</th></tr></thead>
              <tbody>
                ${(d3.auditLogs || []).length ? d3.auditLogs.map((a) => `
                  <tr>
                    <td>${new Date(a.ts).toLocaleTimeString('zh-CN')}</td>
                    <td>${reportText(a.actor)}</td>
                    <td><span class="badge info">${reportText(a.action_type)}</span></td>
                    <td>${reportText(a.batch_id || '—')}</td>
                    <td>${reportText(a.summary)}</td>
                  </tr>
                `).join('') : '<tr><td colspan="5" class="muted">暂无操作审计留痕</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    if (liveOnly) {
      const template = document.createElement('template');
      template.innerHTML = html;
      for (const section of template.content.querySelectorAll('[data-d3-live]')) {
        content.querySelector(`[data-d3-live="${section.dataset.d3Live}"]`)?.replaceWith(section);
      }
      return;
    }
    content.innerHTML = html;
    content.querySelector('#d-exp-type')?.addEventListener('change', (e) => { dLocal.exportType = e.target.value; });
    content.querySelector('#d-exp-from')?.addEventListener('change', (e) => { dLocal.exportFrom = e.target.value; });
    content.querySelector('#d-exp-to')?.addEventListener('change', (e) => { dLocal.exportTo = e.target.value; });
    content.querySelector('#d-exp-preview')?.addEventListener('click', async () => {
      const qs = new URLSearchParams({ type: dLocal.exportType, from: dLocal.exportFrom, to: dLocal.exportTo, preview: '1' });
      dLocal.exportPreview = await fetch(`/api/d/export?${qs}`).then((r) => r.json());
      renderBoard(document.getElementById('board-d'));
    });
    content.querySelector('#d-exp-download')?.addEventListener('click', async () => {
      const qs = new URLSearchParams({ type: dLocal.exportType, from: dLocal.exportFrom, to: dLocal.exportTo });
      const a = document.createElement('a');
      a.href = `/api/d/export?${qs}`;
      a.download = `pengchengba-${dLocal.exportType}.csv`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(async () => {
        await loadTabData('d3');
        renderBoard(document.getElementById('board-d'));
      }, 450);
    });
  }

  function renderFarmersTab(content, boardD) {
    content.innerHTML = renderFarmerAuditSection(dLocal.farmers, {
      filter: dLocal.farmerFilter,
      title: 'D 岗 · 农户实名与挂账准入审核台账',
    });
    bindFarmerAuditEvents(content, {
      actorRole: 'D',
      onFilterChange: (nextFilter) => {
        dLocal.farmerFilter = nextFilter;
        renderBoard(boardD);
      },
      onJudged: async (res) => {
        await loadDashboardData('farmers');
        renderBoard(boardD);
        showNotice(`✓ 已更新农户 ${res.farmer?.name || ''} 审核状态：${res.farmer?.certStatus === 'approved' ? '通过（可挂账）' : '已驳回'}`);
      },
    });
  }

  function openZoneEditModal(zone, boardD) {
    const modal = document.getElementById('wb-modal');
    const box = document.getElementById('wb-box');
    if (!modal || !box || !zone) return;
    const isPoly = zone.shape === 'polygon';
    modal.classList.add('open');
    box.innerHTML = `
      <div class="wb-head">
        <div>
          <h3 style="margin:0;color:#fff;font-size:16px">编辑管控空域 · ${reportText(zone.id)}</h3>
          <div class="muted small" style="margin-top:3px">修改区域名称${isPoly ? '' : '或管控半径'}后实时同步至 3D 地图、C 岗五道闸与 audit_log</div>
        </div>
        <button class="cmd tiny warn" id="dz-close">关闭 ✕</button>
      </div>
      <div class="a-form-grid" style="grid-template-columns:${isPoly ? '1fr' : '2fr 1fr'}">
        <label>管控区域名称 *<input id="dz-name" maxlength="48" value="${reportText(zone.name).replaceAll('"', '&quot;')}" placeholder="例如：五谷台施工临时禁飞区" /></label>
        ${isPoly ? '' : `<label>管控半径 (60–600m)<input id="dz-radius" type="number" min="60" max="600" step="10" value="${Number(zone.radiusM || 160)}" /></label>`}
      </div>
      ${isPoly ? `<div class="muted small" style="margin-bottom:10px">形状：任意多边形 · ${zone.polygon?.length || 0} 个顶点 · 约 ${((zone.areaSqM || 0) / 10000).toFixed(2)} 万㎡</div>` : ''}
      <div id="dz-err" style="color:#ff8a96;font-size:12px;min-height:18px;margin-bottom:8px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="ctrl small" id="dz-cancel">取消</button>
        <button class="ctrl small go" id="dz-save">保存修改</button>
      </div>
    `;
    const close = () => modal.classList.remove('open');
    box.querySelector('#dz-close')?.addEventListener('click', close);
    box.querySelector('#dz-cancel')?.addEventListener('click', close);
    box.querySelector('#dz-save')?.addEventListener('click', async () => {
      const name = box.querySelector('#dz-name').value.trim();
      const radiusEl = box.querySelector('#dz-radius');
      const radiusM = radiusEl ? Number(radiusEl.value) : undefined;
      const errEl = box.querySelector('#dz-err');
      if (!name) { errEl.textContent = '请输入管控区域名称'; return; }
      if (!isPoly && (!Number.isFinite(radiusM) || radiusM < 60 || radiusM > 600)) { errEl.textContent = '半径需在 60 到 600 米之间'; return; }
      try {
        const res = await fetch('/api/zones/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(isPoly ? { id: zone.id, name } : { id: zone.id, name, radiusM }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || '更新失败');
        close();
        await refreshSnapshot();
        drawAll();
        renderBoard(boardD);
        showNotice(`✓ 已更新管控空域 ${zone.id}：「${data.zone?.name || name}」${isPoly ? '' : `（${data.zone?.radiusM || radiusM}m）`}`);
      } catch (e) {
        errEl.textContent = e.message || '保存失败';
      }
    });
  }

  function zoneMetaText(z) {
    if (z.shape === 'polygon' && Array.isArray(z.polygon)) {
      const areaHa = ((z.areaSqM || 0) / 10000).toFixed(2);
      return `${reportText(z.name)} · 多边形 ${z.polygon.length} 顶点 · 约 ${areaHa} 万㎡`;
    }
    return `${reportText(z.name)} · 半径 ${z.radiusM}m`;
  }

  function renderZonesTab(content, snap) {
    const zones = snap.noflyZones || [];
    content.innerHTML = `
      <div class="a-card">
        <div class="panel-head">
          <h3 class="panel-title">空域禁飞区与风险区总控 (${zones.filter((z) => z.active).length}/${zones.length} 生效)</h3>
          <button class="ctrl small warn" id="d-zone-add">+ 地图手绘禁飞区</button>
        </div>
        <div class="muted small" style="margin-bottom:10px">点击「+ 地图手绘禁飞区」可在三维地图上点选任意多边形；切换、改名或删除均实时下发至 C 岗五道闸与 B 岗起飞前安检。</div>
        ${zones.length ? zones.map((z) => `
          <div class="match-row" style="padding:8px 10px">
            <span class="m-id">${reportText(z.id)}</span>
            <span class="m-meta">${zoneMetaText(z)}</span>
            <span class="badge ${z.active ? 'bad' : 'info'}">${z.active ? '禁飞生效中' : '未启用'}</span>
            <div style="display:flex;gap:6px;flex-shrink:0">
              <button class="cmd tiny" data-z-toggle="${reportText(z.id)}">${z.active ? '撤除' : '启用'}</button>
              <button class="cmd tiny" data-z-edit="${reportText(z.id)}">改名</button>
              <button class="cmd tiny warn" data-z-remove="${reportText(z.id)}">删除</button>
            </div>
          </div>
        `).join('') : '<div class="muted small" style="padding:12px 0">当前暂无管控空域，可点击右上角「+ 地图手绘禁飞区」新增。</div>'}
      </div>
    `;
    const boardD = document.getElementById('board-d');
    content.querySelector('#d-zone-add')?.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('twin:nfz-place', { detail: { on: true, returnRole: 'D' } }));
    });
    content.querySelectorAll('[data-z-toggle]').forEach((b) =>
      b.addEventListener('click', async () => {
        await fetch('/api/zones/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.zToggle }) });
        await refreshSnapshot();
        drawAll();
        renderBoard(boardD);
      })
    );
    content.querySelectorAll('[data-z-edit]').forEach((b) =>
      b.addEventListener('click', () => {
        const z = zones.find((x) => x.id === b.dataset.zEdit);
        if (z) openZoneEditModal(z, boardD);
      })
    );
    content.querySelectorAll('[data-z-remove]').forEach((b) =>
      b.addEventListener('click', async () => {
        const z = zones.find((x) => x.id === b.dataset.zRemove);
        if (!z) return;
        if (!confirm(`确认删除管控空域「${z.name}」(${z.id})？`)) return;
        try {
          const res = await fetch('/api/zones/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: z.id }),
          });
          const data = await res.json();
          if (!res.ok || data.error) throw new Error(data.error || '删除失败');
          await refreshSnapshot();
          drawAll();
          renderBoard(boardD);
          showNotice(`✓ 已删除管控空域「${z.name}」(${z.id})`);
        } catch (e) {
          alert(e.message || '删除失败');
        }
      })
    );
  }

  return {
    renderBoard,
    loadDashboardData,
    refreshLive,
    get tab() { return dLocal.tab; },
  };
}
