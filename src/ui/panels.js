// 四岗位面板：同一份世界状态，四个独立岗位视图
import { createRoleAController } from './roleA.js?v=20261204-monitor';
import { createRoleDController } from './roleD.js?v=20261204-auth1';

const $ = (sel, root = document) => root.querySelector(sel);

const state = {
  role: 'C',
  dMode: 'view', // 'view' 只读总控 | 'admin' 运营管理
  cDispatchMode: 'auto', // 'auto' | 'confirm_b'
  cDispatchNotice: '',
  cLiveFormOpen: false,
  animateMiniForm: false,
  cOrderSortiePick: {}, // { orderId: droneId }
  dFilter: 'all',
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
  dCamPreset: null,
  uiLockUntil: 0,
  manualJoyDragging: false,
  joyLeft: { x: 0, y: 0 },
  joyRight: { x: 0, y: 0 },
};

let drawHook = null;
let refreshBottomHook = null;
let refreshCostView = null;
function drawAll() {
  drawHook?.();
}
function refreshBottom() {
  refreshBottomHook?.();
}

async function refreshAExtras() {
  try {
    const [l, a] = await Promise.all([
      fetch('/api/a/ledger', { cache: 'no-store' }).then((r) => r.json()),
      fetch('/api/a/analytics', { cache: 'no-store' }).then((r) => r.json()),
    ]);
    state.ledger = l.devices || [];
    state.analytics = a;
  } catch {}
}

async function refreshOrders() {
  try {
    const r = await fetch('/api/orders?limit=25', { cache: 'no-store' });
    if (r.ok) state.orders = (await r.json()).orders || [];
  } catch (e) {
    /* ignore */
  }
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// ---------------- 成本计算（与 A 岗口径一致） ----------------
function calcCost(p) {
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

const fmt = (n, d = 0) =>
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

async function reloadCost() {
  const [cost, analytics] = await Promise.all([
    fetch('/api/cost', { cache: 'no-store' }),
    fetch('/api/a/analytics', { cache: 'no-store' }),
  ]);
  if (!cost.ok || !analytics.ok) throw new Error('成本结果读取失败');
  [state.cost, state.analytics] = await Promise.all([cost.json(), analytics.json()]);
  await Promise.all([refreshCostView?.(), refreshOpenMatch()]);
}

function scheduleSave(field, value) {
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

function resetCost() {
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

// ---------------- A 数据分析：图表辅助 + 宽屏工作台 ----------------
function trendSvg(months, w = 320, h = 135) {
  if (!months || !months.length) return '<div class="muted small">暂无趋势数据</div>';
  const maxV = Math.max(...months.flatMap((m) => [m.histRev, m.curRev]), 1000);
  const padL = 10, padR = 10, padT = 16, padB = 22;
  const cw = w - padL - padR, ch = h - padT - padB;
  const pt = (vals) => vals.map((v, i) => `${(padL + (i / Math.max(1, vals.length - 1)) * cw).toFixed(1)},${(padT + ch - (v / maxV) * ch).toFixed(1)}`).join(' ');
  const histPts = pt(months.map((m) => m.histRev));
  const curPts = pt(months.map((m) => m.curRev));
  const labels = months.map((m, i) => `<text x="${(padL + (i / Math.max(1, months.length - 1)) * cw).toFixed(1)}" y="${h - 5}" text-anchor="middle" fill="#849bb0" font-size="9">${m.month}</text>`).join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <polyline fill="none" stroke="#7f93a6" stroke-width="2" stroke-dasharray="4 3" points="${histPts}"/>
    <polyline fill="none" stroke="#28d7ff" stroke-width="2.5" points="${curPts}"/>
    ${labels}
  </svg>`;
}

function elasticitySvg(baseAmt = 260, w = 320, h = 135) {
  const pts = [];
  const profPts = [];
  for (let i = 0; i <= 8; i++) {
    const pRatio = 0.7 + i * 0.08; // 0.7x .. 1.34x
    const demand = Math.max(10, Math.round(100 * Math.pow(pRatio, -1.35)));
    const x = 14 + (i / 8) * (w - 28);
    const yD = 18 + (1 - Math.min(1, demand / 160)) * (h - 42);
    const rev = demand * pRatio * baseAmt * 0.0025;
    const yR = 18 + (1 - Math.min(1, rev / 120)) * (h - 42);
    pts.push(`${x.toFixed(1)},${yD.toFixed(1)}`);
    profPts.push(`${x.toFixed(1)},${yR.toFixed(1)}`);
  }
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <polyline fill="none" stroke="#ffb020" stroke-width="2.2" points="${pts.join(' ')}"/>
    <polyline fill="none" stroke="#2be08a" stroke-width="2.2" points="${profPts.join(' ')}"/>
    <text x="14" y="${h - 5}" fill="#849bb0" font-size="9">0.7×低价引流</text>
    <text x="${w / 2}" y="${h - 5}" text-anchor="middle" fill="#2be08a" font-size="9">1.0×均衡收益点</text>
    <text x="${w - 14}" y="${h - 5}" text-anchor="end" fill="#849bb0" font-size="9">1.35×溢价</text>
  </svg>`;
}

function openAWorkbench() {
  const modal = document.getElementById('wb-modal');
  const box = document.getElementById('wb-box');
  if (!modal || !box) return;
  modal.classList.add('open');

  const an = state.analytics || { costBreakdown: [], months: [], fixedTotal: 0, perTripCost: 0, breakeven: 0, trips: 180 };
  const devices = state.ledger || [];

  box.innerHTML = `
    <div class="wb-head">
      <div>
        <h3 style="margin:0;color:#fff;font-size:16px">A 岗 · 物流运营数据分析与设备业务台账工作台</h3>
        <div class="muted small" style="margin-top:3px">设备身份档/健康档唯一录入源 · 通过评估方可进入 C 岗运力池 · 四维成本与盈亏弹性分析</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="cmd tiny" id="wb-refresh">刷新数据</button>
        <button class="cmd tiny warn" id="wb-close">关闭 ✕</button>
      </div>
    </div>

    <div style="overflow-x:auto">
      <table class="wb-table">
        <thead>
          <tr>
            <th>编号</th><th>机型</th><th>载重/半径</th><th>机龄/档期</th><th>作业天/电池循环</th>
            <th>维保/保险到期</th><th>健康/损耗/运作分</th><th>业务回流</th><th>准入判定</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${devices.map((d) => {
            const stCls = d.reviewStatus === 'approved' ? 'ok' : d.reviewStatus === 'rejected' ? 'bad' : 'warn';
            const stTxt = d.reviewStatus === 'approved' ? '已准入(可接单)' : d.reviewStatus === 'rejected' ? '已驳回' : '待评估';
            return `<tr>
              <td><b>${d.droneId}</b></td>
              <td>${d.model}</td>
              <td>${d.maxPayloadKg} kg · ${d.radiusKm} km</td>
              <td>${d.ageYears}年 · <span class="muted">${d.weeklySlots}</span></td>
              <td>${d.opsDays}天 · ${d.batteryCycles}次 (${d.battery}%)</td>
              <td>${d.lastMaint} / ${d.insuranceExpiry}</td>
              <td><b style="color:#2be08a">${d.healthScore}</b> / <span style="color:#ffb020">${d.lossScore}</span> / ${d.opsScore}</td>
              <td>${d.totalFlights}单 · ${d.cumDistKm}km · ¥${d.unitCost}/次</td>
              <td><span class="badge ${stCls}">${stTxt}</span>${d.rejectReason ? `<div class="muted" style="font-size:10px">${d.rejectReason}</div>` : ''}</td>
              <td style="white-space:nowrap">
                ${d.reviewStatus === 'approved'
                  ? `<button class="cmd tiny warn" data-wb-rej="${d.droneId}">停用/驳回</button>`
                  : d.reviewStatus === 'rejected'
                  ? `<button class="cmd tiny" data-wb-pass="${d.droneId}">复核通过</button>`
                  : `<button class="cmd tiny" data-wb-pass="${d.droneId}">通过</button>
                     <button class="cmd tiny warn" data-wb-rej="${d.droneId}">驳回</button>`}
                <button class="cmd tiny" data-wb-edit="${d.droneId}">改档</button>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>

    <div class="wb-grid">
      <div class="wb-card">
        <h4 class="panel-title" style="margin-bottom:8px">① 成本结构占比（年固定总成本 ¥${fmt(an.fixedTotal)}）</h4>
        <div class="chart-row">
          <div>${donutSvg(an.costBreakdown.length ? an.costBreakdown : [{ value: 1, color: '#28d7ff' }], 104, '元')}</div>
          <div class="legend-mini">
            ${(an.costBreakdown || []).map((c) => `<div class="legend-row"><i style="background:${c.color}"></i><span>${c.label}</span><b>¥${fmt(c.value)}</b></div>`).join('')}
          </div>
        </div>
      </div>

      <div class="wb-card">
        <h4 class="panel-title" style="margin-bottom:8px">② 往期基线 vs 当前月营收趋势</h4>
        ${trendSvg(an.months, 320, 102)}
        <div class="muted small">盈亏平衡点：年飞 <b style="color:#28d7ff">${an.breakeven}</b> 架次回本 · 当前单次成本 <b>¥${an.perTripCost}</b></div>
      </div>

      <div class="wb-card">
        <h4 class="panel-title" style="margin-bottom:8px">③ 动态定价与需求弹性曲线</h4>
        ${elasticitySvg(an.revenueTrip || 260, 320, 102)}
        <div class="muted small">黄线：下单意愿需求量 · 绿线：综合毛利曲线（当前定价 ¥${an.revenueTrip || 260}）</div>
      </div>
    </div>
  `;

  box.querySelector('#wb-close')?.addEventListener('click', () => modal.classList.remove('open'));
  box.querySelector('#wb-refresh')?.addEventListener('click', async () => { await refreshAExtras(); openAWorkbench(); });

  box.querySelectorAll('[data-wb-pass]').forEach((b) =>
    b.addEventListener('click', async () => {
      await fetch('/api/a/drone/judge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ droneId: b.dataset.wbPass, decision: 'approved' }) });
      await refreshAExtras(); openAWorkbench(); drawAll();
    })
  );
  box.querySelectorAll('[data-wb-rej]').forEach((b) =>
    b.addEventListener('click', async () => {
      const reason = prompt('请输入驳回原因（例如：电池循环超限待保养）：', '电池循环偏高，建议先维保') || '待维保复核';
      await fetch('/api/a/drone/judge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ droneId: b.dataset.wbRej, decision: 'rejected', reason }) });
      await refreshAExtras(); openAWorkbench(); drawAll();
    })
  );
  box.querySelectorAll('[data-wb-edit]').forEach((b) =>
    b.addEventListener('click', async () => {
      const id = b.dataset.wbEdit;
      const cur = devices.find((x) => x.droneId === id);
      if (!cur) return;
      const maxKg = Number(prompt(`调整 ${id} 最大有效载荷 (kg)：`, String(cur.maxPayloadKg)));
      const radKm = Number(prompt(`调整 ${id} 经济作业半径 (km)：`, String(cur.radiusKm)));
      if (!Number.isFinite(maxKg) || !Number.isFinite(radKm)) return;
      await fetch('/api/a/drone/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ droneId: id, maxPayloadKg: maxKg, radiusKm: radKm }) });
      await refreshAExtras(); openAWorkbench();
    })
  );
}

// ---------------- A 数据分析：主入口 ----------------
function renderA(left, right) {
  left.innerHTML = '';
  right.innerHTML = '';

  const openWb = el('button', 'cmd', '⛶ 打开设备台账与图表工作台');
  openWb.style.marginBottom = '10px';
  openWb.addEventListener('click', async () => { await refreshAExtras(); openAWorkbench(); });
  left.append(openWb);

  const bar = el('div', 'subtabs');
  for (const [k, label] of [
    ['dash', '经营/村域'],
    ['ledger', '设备台账'],
    ['cost', '成本结构'],
    ['forecast', '盈亏预测'],
    ['price', '动态定价'],
  ]) {
    const b = el('button', 'subtab' + (state.aTab === k ? ' on' : ''), label);
    b.addEventListener('click', () => {
      state.aTab = k;
      if ((k === 'ledger' || k === 'dash' || k === 'cost') && !state.analytics) refreshAExtras().then(drawAll);
      drawAll();
    });
    bar.append(b);
  }
  left.append(bar);

  const body = el('div', 'sub-body');
  left.append(body);

  if (state.aTab === 'dash') renderDashboard(body, right);
  else if (state.aTab === 'ledger') renderLedgerSide(body, right);
  else if (state.aTab === 'forecast') renderForecast(body, right);
  else if (state.aTab === 'price') renderPrice(body, right);
  else renderCost(body, right);
}

function renderLedgerSide(left, right) {
  left.append(el('h3', 'panel-title', `设备业务台账 · ${(state.ledger || []).length} 台`));
  const list = state.ledger || [];
  if (!list.length) {
    left.append(el('div', 'muted small', '正在拉取设备档案...'));
    refreshAExtras().then(drawAll);
    return;
  }
  for (const d of list) {
    const row = el('div', 'unit clickable');
    row.append(el('span', 'unit-id', d.droneId));
    row.append(el('span', 'unit-st', `${d.model.replace('DJI ', '')} · ${d.maxPayloadKg}kg`));
    const badge = el('span', 'badge ' + (d.reviewStatus === 'approved' ? 'ok' : d.reviewStatus === 'rejected' ? 'bad' : 'warn'), d.reviewStatus === 'approved' ? '通过' : d.reviewStatus === 'rejected' ? '驳回' : '待审');
    row.append(badge);
    row.addEventListener('click', async () => { await refreshAExtras(); openAWorkbench(); });
    left.append(row);
  }

  right.innerHTML = '';
  const an = state.analytics;
  right.append(el('h3', 'panel-title', '四类成本构成占比'));
  if (an?.costBreakdown) {
    const holder = el('div', 'chart-row');
    const svgBox = el('div', 'chart-box');
    svgBox.innerHTML = donutSvg(an.costBreakdown, 100, '元');
    const leg = el('div', 'legend-mini');
    for (const c of an.costBreakdown) {
      const r = el('div', 'legend-row');
      const dot = el('i', ''); dot.style.background = c.color;
      r.append(dot, el('span', '', c.label), el('b', '', '¥' + fmt(c.value)));
      leg.append(r);
    }
    holder.append(svgBox, leg);
    right.append(holder);
  }
  right.append(el('div', 'chain-row muted small', '提示：点击顶部「打开设备台账与图表工作台」可审核设备准入或修改载荷/作业半径。'));
}

// ---------------- 动态定价 ----------------
function renderPrice(left, right) {
  left.append(el('h3', 'panel-title', '供需决定价格'));

  const f = state.pricing;
  const fields = [
    ['weight', '订单重量(kg)', 1],
    ['km', '运送里程(km)', 0.5],
  ];
  for (const [key, label, step] of fields) {
    const row = el('div', 'field');
    row.append(el('label', '', label));
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.step = String(step);
    inp.value = f[key];
    inp.addEventListener('input', () => {
      f[key] = Number(inp.value) || 0;
      renderPriceResult(right);
    });
    row.append(inp);
    left.append(row);
  }

  left.append(
    el('div', 'muted small', '基础价按拼载规则：首 5kg 15 元，每加 1kg 加 2 元，超 3km 每 km 加 6 元。供需系数由“待派单 ÷ 可用运力”决定。')
  );

  renderPriceResult(right);
}

function renderPriceResult(right) {
  const f = state.pricing;
  const snap = state.snapshot || {};
  const drones = snap.drones || [];
  const idle = drones.filter((d) => d.status === 'idle').length;
  const pending = (snap.orders || []).filter((o) => o.status === 'pending').length;

  const base = 15 + Math.max(0, f.weight - 5) * 2 + Math.max(0, f.km - 3) * 6;
  const ratio = pending / Math.max(1, idle);
  const coef = Math.min(1.6, Math.max(0.85, 1 + (ratio - 1) * 0.3));
  const quote = base * coef;

  right.innerHTML = '';
  right.append(el('h3', 'panel-title', '报价'));

  const rows = [
    ['基础价', '¥' + fmt(base, 2)],
    ['待派单', pending + ' 单'],
    ['可用运力', idle + ' 架待命'],
    ['供需比', ratio.toFixed(2)],
    ['供需系数', coef.toFixed(2) + '×'],
    ['最终报价', '¥' + fmt(quote, 2)],
    ['建议', ratio > 1.5 ? '运力紧张，可加价' : ratio < 0.6 ? '运力闲置，可促销' : '供需平衡，维持原价'],
  ];

  for (const [k, v] of rows) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', k));
    const cls = k === '最终报价' ? 'v ok' : k === '供需系数' && coef > 1.2 ? 'v bad' : 'v';
    row.append(el('b', cls, v));
    right.append(row);
  }

  const chain = el('div', 'chain');
  chain.append(el('div', 'chain-row', `输入  ${f.weight} kg / ${f.km} km　待派 ${pending} 单　待命 ${idle} 架`));
  chain.append(el('div', 'chain-row', `计算  基础 ${fmt(base, 2)} × 系数 ${coef.toFixed(2)} = ${fmt(quote, 2)}`));
  chain.append(el('div', 'chain-row', `结果  报价 ¥${fmt(quote, 2)}，${ratio > 1.5 ? '运力紧张' : ratio < 0.6 ? '运力闲置' : '供需平衡'}`));
  right.append(chain);
}

function renderForecast(left, right) {
  left.append(el('h3', 'panel-title', '直播波次 → 发货单量'));

  const f = state.forecast;
  const fields = [
    ['online', '在线人数', 100],
    ['ctr', '商品点击率(%)', 1],
    ['cvr', '转化率(%)', 0.1],
  ];

  for (const [key, label, step] of fields) {
    const row = el('div', 'field');
    row.append(el('label', '', label));
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.step = String(step);
    inp.value = f[key];
    inp.addEventListener('input', () => {
      f[key] = Number(inp.value) || 0;
      renderForecastResult(right);
    });
    row.append(inp);
    left.append(row);
  }

  left.append(
    el('div', 'muted small', '预测单量 = 在线人数 × 点击率 × 转化率。三点二% 是单看转化率，若再乘点击率就是综合转化率。')
  );

  renderForecastResult(right);
}

function renderForecastResult(right) {
  const f = state.forecast;
  const cap = state.cfg?.uav?.max_trips_day || 8;
  const fleet = state.fleetSize || 4;
  const perSortie = state.perSortie || 4;

  const combined = (f.ctr / 100) * (f.cvr / 100);
  const orders = f.online * combined;
  const sorties = Math.ceil(orders / perSortie);
  const capacity = fleet * cap;
  const gap = sorties - capacity;
  const extraDrones = gap > 0 ? Math.ceil(gap / cap) : 0;

  right.innerHTML = '';
  right.append(el('h3', 'panel-title', '预测结果'));

  const rows = [
    ['综合转化率', (combined * 100).toFixed(2) + '%'],
    ['预测单量', fmt(orders, 0) + ' 单'],
    ['单架次可载', perSortie + ' 单（95kg ÷ 25kg）'],
    ['需要架次', fmt(sorties) + ' 架次'],
    ['现有运力', fmt(capacity) + ' 架次（' + fleet + ' 架 × ' + cap + '）'],
    ['缺口', (gap > 0 ? '+' : '') + fmt(gap) + ' 架次'],
    ['建议加机', gap > 0 ? extraDrones + ' 架' : '无需'],
  ];

  for (const [k, v] of rows) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', k));
    const cls = k === '缺口' || k === '建议加机' ? (gap > 0 ? 'v bad' : 'v ok') : 'v';
    row.append(el('b', cls, v));
    right.append(row);
  }

  const chain = el('div', 'chain');
  chain.append(el('div', 'chain-row', `输入  在线 ${f.online} 人 × 点击 ${f.ctr}% × 转化 ${f.cvr}%`));
  chain.append(el('div', 'chain-row', `计算  ${fmt(orders, 0)} 单 ÷ ${perSortie} 单/架次 = ${fmt(sorties)} 架次`));
  chain.append(
    el(
      'div',
      'chain-row',
      gap > 0
        ? `结果  运力缺 ${fmt(gap)} 架次，需加 ${extraDrones} 架机`
        : `结果  运力充足，余量 ${fmt(-gap)} 架次`
    )
  );
  right.append(chain);
}

// ---------------- A 数据分析：成本账 ----------------
function renderCost(left, right) {
  left.innerHTML = '';
  left.append(el('h3', 'panel-title', '成本参数（改动即时重算）'));

  const p = state.cost.param;
  const fields = [
    ['purchase_price', '购机价(元)', 500],
    ['amort_years', '摊销年限(年)', 1],
    ['battery_price', '电池单价(元)', 100],
    ['battery_count', '电池数量(块)', 1],
    ['battery_cycles', '电池循环(次)', 10],
    ['annual_trips', '年作业架次', 1],
    ['revenue_trip', '单次收入(元)', 1],
  ];

  const inputs = {};
  for (const [key, label, step] of fields) {
    const row = el('div', 'field');
    row.append(el('label', '', label));
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.step = String(step);
    inp.value = p[key];
    inp.addEventListener('input', () => {
      p[key] = Number(inp.value) || 0;
      renderAResult(right);
      scheduleSave(key, p[key]);
    });
    row.append(inp);
    inputs[key] = inp;
    left.append(row);
  }

  renderAResult(right);
}

function renderAResult(right) {
  const p = state.cost.param;
  const c = calcCost(p);
  right.innerHTML = '';
  right.append(el('h3', 'panel-title', '核算结果'));

  const rows = [
    ['年折旧', fmt(c.depreciation)],
    ['年电池损耗', fmt(c.annualBattery)],
    ['年固定成本', fmt(c.fixed)],
    ['单次成本', fmt(c.perTrip, 1)],
    ['包机价(元/架次)', fmt(p.revenue_trip)],
    ['拼载均价(元/票)', '15'],
    ['单次盈亏', (c.margin >= 0 ? '+' : '') + fmt(c.margin, 1)],
    ['保本架次', fmt(c.breakeven)],
    ['当前利用率', (c.util * 100).toFixed(0) + '%'],
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', k));
    row.append(el('b', c.margin < 0 && k === '单次盈亏' ? 'v bad' : 'v', v));
    right.append(row);
  }

  const chain = el('div', 'chain');
  chain.append(el('div', 'chain-row', `输入  年作业 ${p.annual_trips} 架次`));
  chain.append(el('div', 'chain-row', `计算  ${fmt(c.fixed)} ÷ ${p.annual_trips} = ${fmt(c.perTrip, 1)} 元/次`));
  chain.append(
    el('div', 'chain-row', `结果  单次${c.margin >= 0 ? '盈' : '亏'} ${fmt(Math.abs(c.margin), 1)} 元 · 保本 ${fmt(c.breakeven)} 架次`)
  );
  right.append(chain);
}

// ---------------- C 调度撮合 ----------------
function clearOrderMatch() {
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

async function refreshOpenMatch() {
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

let snapInFlight = null;
async function refreshSnapshot() {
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
const KIND_STATUS = {
  idle: '待机可接单', awaiting_b: '待B确认', loading: '装货备飞', takeoff: '起飞爬升', enroute: '航线巡航',
  hovering: '悬停作业', returning: '自动返航', landing: '进场降落', charging: '充电中',
  manual: 'B岗驾驶中', standby: '备降离线', fault: '维修/故障',
};

function findDrone(id) {
  const list = state.snapshot?.drones || [];
  return list.find((d) => d.id === id) || null;
}

function fmtClockShort(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function openDroneDetailModal(droneId) {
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

function renderDroneCard(box, role) {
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

// ---------------- A 岗：数据中心（SVG 图表，无依赖） ----------------
function donutSvg(parts, size = 108, unit = '架') {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const r = size / 2 - 9;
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
      return `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" stroke="${p.color}" stroke-width="13" fill="none"/>`;
    })
    .join('');
  const txt = total >= 10000 ? `${(total / 10000).toFixed(1)}万` : String(total);
  const fs = txt.length >= 4 ? 14 : 19;
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${cx}" cy="${cy}" r="${r}" stroke="rgba(120,170,210,.18)" stroke-width="13" fill="none"/>
    ${segs}
    <text x="${cx}" y="${cy - 1}" text-anchor="middle" fill="#dbe7f2" font-size="${fs}" font-weight="600">${txt}</text>
    <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#7f93a6" font-size="9">${unit}</text>
  </svg>`;
}

function barsSvg(items, w = 232, h = 76) {
  const n = items.length || 1;
  const gap = 3;
  const bw = Math.max(4, (w - gap * (n - 1)) / n);
  const bars = items
    .map((it, i) => {
      const bh = Math.max(2, (it.value / 100) * (h - 14));
      const x = i * (bw + gap);
      const y = h - 10 - bh;
      const color = it.value < 30 ? '#ff4d5e' : it.value < 60 ? '#ffb020' : '#2be08a';
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${color}" opacity="0.9"/>`;
    })
    .join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bars}
    <line x1="0" y1="${h - 9}" x2="${w}" y2="${h - 9}" stroke="rgba(120,170,210,.25)"/>
  </svg>`;
}

function renderDashboard(left, right) {
  const snap = state.snapshot || { drones: [], orders: [] };
  const drones = snap.drones || [];
  const orders = snap.orders || [];

  const count = (st) => drones.filter((d) => d.status === st).length;
  const idle = count('idle');
  const flying = count('enroute') + count('returning') + count('hovering') + count('manual');
  const charging = count('charging');
  const other = Math.max(0, drones.length - idle - flying - charging);

  const os = snap.orderStats || null;
  const pending = os ? os.pending : orders.filter((o) => o.status === 'pending').length;
  const assigned = os ? os.assigned : orders.filter((o) => o.status === 'assigned').length;
  const delivered = os ? os.delivered : orders.filter((o) => o.status === 'delivered').length;
  const totalOrders = Math.max(1, pending + assigned + delivered);

  left.innerHTML = '';
  left.append(el('h3', 'panel-title', '实时仪表盘'));

  const kpi = el('div', 'kpi-grid');
  for (const [label, val, cls] of [
    ['在飞', flying, 'ok'],
    ['待命', idle, ''],
    ['充电', charging, ''],
    ['积压订单', pending, pending > 10 ? 'bad' : ''],
  ]) {
    const c = el('div', 'kpi');
    c.append(el('b', cls, String(val)));
    c.append(el('span', '', label));
    kpi.append(c);
  }
  left.append(kpi);

  left.append(el('h3', 'panel-title', '运力健康'));
  const wrap = el('div', 'chart-row');
  const svg = donutSvg([
    { value: flying, color: '#25d0ff' },
    { value: idle, color: '#8f9aa8' },
    { value: charging, color: '#2be08a' },
    { value: other, color: '#6b7684' },
  ]);
  const holder = el('div', 'chart-box');
  holder.innerHTML = svg;
  wrap.append(holder);

  const legend = el('div', 'legend-mini');
  for (const [label, val, color] of [
    ['在飞', flying, '#25d0ff'],
    ['待命', idle, '#8f9aa8'],
    ['充电', charging, '#2be08a'],
    ...(other > 0 ? [['其他', other, '#6b7684']] : []),
  ]) {
    const row = el('div', 'legend-row');
    const dot = el('i', '');
    dot.style.background = color;
    row.append(dot, el('span', '', label), el('b', '', String(val)));
    legend.append(row);
  }
  wrap.append(legend);
  left.append(wrap);

  right.innerHTML = '';
  right.append(el('h3', 'panel-title', '逐机电量'));
  const bars = el('div', 'chart-box');
  bars.innerHTML = barsSvg(drones.map((d) => ({ value: d.battery })));
  right.append(bars);

  right.append(el('h3', 'panel-title', '订单状态构成'));
  const segs = [
    { label: '待派', value: pending, color: '#ffb020' },
    { label: '已派', value: assigned, color: '#25d0ff' },
    { label: '送达', value: delivered, color: '#2be08a' },
  ];
  const stack = el('div', 'stack');
  for (const s of segs) {
    const part = el('i', '');
    part.style.width = ((s.value / totalOrders) * 100).toFixed(1) + '%';
    part.style.background = s.color;
    stack.append(part);
  }
  right.append(stack);

  for (const s of segs) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', s.label));
    row.append(el('b', 'v', s.value + ' 单'));
    right.append(row);
  }

  const chain = el('div', 'chain');
  chain.append(el('div', 'chain-row', `合计 ${pending + assigned + delivered} 单 · 机队 ${drones.length} 架`));
  chain.append(
    el(
      'div',
      'chain-row',
      pending > drones.length * 2 ? '提示：积压超过机队 2 倍，建议扩容或加急' : '运力与订单基本匹配'
    )
  );
  right.append(chain);

  // 村域每月经营指标（支持直接在 3D 地图点击村名联动查看）
  const vList = (state.analytics?.villageStats || []).filter((v) => v.lon && v.lat);
  right.append(el('h3', 'panel-title', '村域经营指标（点地图村名切换）'));
  if (!vList.length) {
    right.append(el('div', 'muted small', '加载村域经营统计中...'));
  } else {
    const picked = state.selectedVillage ? vList.find((v) => v.name === state.selectedVillage.name || v.id === state.selectedVillage.id) : vList[0];
    const pills = el('div', 'subtabs pill-wrap');
    for (const v of vList) {
      const b = el('button', 'subtab' + (picked && picked.id === v.id ? ' on' : ''), v.name);
      b.addEventListener('click', () => {
        state.selectedVillage = { id: v.id, name: v.name };
        drawAll();
      });
      pills.append(b);
    }
    right.append(pills);
    if (picked) {
      for (const [k, v] of [
        ['选中村落', picked.name],
        ['月订单量', picked.orders + ' 单'],
        ['吊运/农飞规模', `${picked.kg}kg · ${picked.acres}亩`],
        ['月度应收', '¥' + fmt(picked.revenue)],
        ['挂账待结 / 准点率', `¥${fmt(picked.creditPending)} · ${picked.onTimeRate == null ? '—' : `${picked.onTimeRate}%`}`],
      ]) {
        const row = el('div', 'kv');
        row.append(el('span', 'k', k));
        row.append(el('b', 'v', String(v)));
        right.append(row);
      }
    }
  }
}

function renderC(left, right) {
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

// ---------------- B 装备作业（拟真双摇杆 + 连续键盘操控 + 全局安检弹窗） ----------------
async function sendCmd(droneId, cmd) {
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

function bindPreflightButton(button, order, actor = 'B') {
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

function openBReceipt(droneId) {
  if (state.role !== 'B') document.querySelector('.role-tab[data-role="B"]')?.click();
  if (state.selectedDrone !== droneId) pickFromPool(droneId);
}

// ---------------- 全局待接单提示和 B 岗安检弹窗 ----------------
function renderGlobalBPopup(fromSnapshot = false) {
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

// ---------------- 运力池（C / B 共用：100% 源自 A 岗档案 + 五色统计 + 老年机标黄） ----------------
function classifyPoolBucket(d) {
  if (d.status === 'fault' || d.landed) return 'red';
  if (['loading', 'takeoff', 'enroute', 'hovering', 'returning', 'landing', 'awaiting_b', 'manual'].includes(d.status)) return 'blue';
  if (d.status === 'standby' || (d.reviewStatus && d.reviewStatus !== 'approved')) return 'gray';
  if (d.status === 'charging' || d.isAged) return 'yellow';
  return 'green';
}

function renderPool(box, onPick) {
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

function pickFromPool(id) {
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

function getActiveBDrone() {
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

function renderB(left, right) {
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

function updateBTelemetryInPlace(right, left) {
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

// ---------------- D 平台运营（明确划分 只读总控大屏 vs 运营结算管理） ----------------
async function settleOrder(orderId) {
  try {
    await fetch('/api/settle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId }),
    });
    await refreshReport();
    drawAll();
  } catch (e) {
    console.warn('settle fail', e);
  }
}

async function refreshReport() {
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

function renderD(left, right) {
  const snap = state.snapshot || {};
  const rep = state.report?.summary || {};
  const isAdmin = state.dMode === 'admin';

  left.innerHTML = '';
  // 权限切换：只读总控大屏 vs 运营结算管理
  const modeBar = el('div', 'seg-row');
  for (const [m, lbl] of [['view', '👁 只读总控大屏'], ['admin', '⚙ 运营结算管理']]) {
    const b = el('button', state.dMode === m ? 'on' : '', lbl);
    b.addEventListener('click', () => { state.dMode = m; drawAll(); });
    modeBar.append(b);
  }
  left.append(modeBar);

  // 多视角大屏导览预设机位（带激活高亮）
  left.append(el('h3', 'panel-title', '大屏多视角导览'));
  const cams = el('div', 'ctrl-grid');
  for (const [preset, lbl] of [['overview', '全村俯瞰'], ['routes', '骨干航线'], ['hub', '场镇枢纽'], ['alert', '告警特写']]) {
    const b = el('button', 'ctrl small' + (state.dCamPreset === preset ? ' on' : ''), lbl);
    b.addEventListener('click', () => {
      state.dCamPreset = preset;
      window.dispatchEvent(new CustomEvent('twin:camera-preset', { detail: { preset } }));
      drawAll();
    });
    cams.append(b);
  }
  left.append(cams);

  left.append(el('h3', 'panel-title', '平台全局运营驾驶舱'));
  const rows = [
    ['今日总订单', rep.orders_today ?? 0],
    ['累计已送达', rep.delivered_all ?? 0],
    ['已核销结算', rep.settled_count ?? 0],
    ['实收结算额', '¥' + fmt(rep.settled_amount ?? 0, 2)],
    ['当前在飞架次', snap.moving ?? 0],
    ['已准入运力', (snap.matchMetrics?.approvedCount ?? snap.count ?? 0) + ' 架'],
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'kv');
    row.append(el('span', 'k', k));
    row.append(el('b', 'v', String(v)));
    left.append(row);
  }

  // 安全告警汇总
  left.append(el('h3', 'panel-title', `双屏告警监控 (${(snap.alerts || []).length})`));
  const alts = (snap.alerts || []).slice(0, 3);
  if (!alts.length) left.append(el('div', 'muted small', '当前空域与订单时效运行正常'));
  for (const a of alts) {
    const ac = el('div', 'alert-card ' + (a.level || 'info'));
    ac.innerHTML = `<b>${a.title}</b><span>${a.detail || ''}</span>`;
    left.append(ac);
  }

  // 右侧栏：只读查看 vs 管理动作（禁飞区控制 + 待回单核销）
  right.innerHTML = '';
  const head = el('div', 'panel-head');
  head.append(el('h3', 'panel-title', isAdmin ? '空域管理与结算台' : '只读监控 · 禁飞区与订单'));
  const exp = el('button', 'cmd tiny', '导出报表');
  exp.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = '/api/report/export';
    a.download = 'pengchengba-report.csv';
    document.body.append(a);
    a.click();
    a.remove();
  });
  head.append(exp);
  right.append(head);

  if (!isAdmin) {
    const tip = el('div', 'alert-card');
    tip.innerHTML = '<b>🔒 当前处于只读演示模式</b><span>切换左侧「运营结算管理」后可划定禁飞区与核销回单。</span>';
    right.append(tip);
  }

  // 禁飞空域列表
  const nfzHead = el('div', 'panel-head');
  nfzHead.append(el('h3', 'panel-title', `禁飞/风险空域 (${(snap.noflyZones || []).filter((z) => z.active).length} 生效)`));
  if (isAdmin) {
    const addZ = el('button', 'cmd tiny warn', '+ 地图手绘空域');
    addZ.addEventListener('click', () => window.dispatchEvent(new CustomEvent('twin:nfz-place', { detail: { on: true } })));
    nfzHead.append(addZ);
  }
  right.append(nfzHead);

  for (const z of snap.noflyZones || []) {
    const r = el('div', 'match-row');
    r.append(el('span', 'm-id', z.id));
    r.append(el('span', 'm-meta', z.shape === 'polygon' ? `${z.name} (${z.polygon?.length || 0}点多边形)` : `${z.name} (${z.radiusM}m)`));
    if (isAdmin) {
      const tg = el('button', 'cmd tiny', z.active ? '撤除' : '启用');
      tg.addEventListener('click', async () => {
        await fetch('/api/zones/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: z.id }) });
        await refreshSnapshot(); drawAll();
      });
      r.append(tg);
    } else {
      r.append(el('span', 'badge ' + (z.active ? 'bad' : 'info'), z.active ? '禁飞中' : '未启用'));
    }
    right.append(r);
  }

  // 订单筛选与待结算回单
  right.append(el('h3', 'panel-title', '订单回单与挂账结算'));
  const fBar = el('div', 'subtabs');
  for (const [f, lbl] of [['all', '全部'], ['lift', '吊运'], ['spray', '打药'], ['spread', '撒肥']]) {
    const b = el('button', 'subtab' + (state.dFilter === f ? ' on' : ''), lbl);
    b.addEventListener('click', () => { state.dFilter = f; drawAll(); });
    fBar.append(b);
  }
  right.append(fBar);

  const list = (state.pendingSettle || []).filter((o) => {
    if (state.dFilter === 'all') return true;
    let ex = {};
    try { ex = o.extra ? (typeof o.extra === 'string' ? JSON.parse(o.extra) : o.extra) : {}; } catch {}
    return (ex.serviceType || 'lift') === state.dFilter;
  });

  if (!list.length) {
    right.append(el('div', 'muted small', '当前筛选下暂无待核销回单。'));
    return;
  }
  for (const o of list.slice(0, 6)) {
    const row = el('div', 'order');
    row.append(el('span', 'order-id', o.id));
    row.append(el('span', 'order-route', `${o.from_port} → ${o.to_port} · ${o.weight_kg}kg`));
    if (isAdmin) {
      const go = el('button', 'cmd tiny', '核销结算');
      go.addEventListener('click', () => settleOrder(o.id));
      row.append(go);
    } else {
      row.append(el('span', 'badge warn', '待结算'));
    }
    right.append(row);
  }
}

// ---------------- 入口 ----------------
export function mountPanels(root, authUser = null) {
  const allowedRoles = authUser?.isSuper
    ? ['A', 'B', 'C', 'D']
    : ['A', 'B', 'C', 'D'].filter((r) => (authUser?.permissions || []).includes(r));
  const canRole = (r) => allowedRoles.includes(r);
  document.querySelectorAll('.role-tab[data-role]').forEach((tab) => {
    tab.style.display = canRole(tab.dataset.role) ? '' : 'none';
  });

  const left = $('#panel-left', root);
  const right = $('#panel-right', root);
  const bottom = $('#panel-bottom', root);
  const boardA = $('#board-a', root);
  const boardD = $('#board-d', root);
  const roleA = createRoleAController({ state, refreshAExtras, scheduleSave, resetCost, drawAll });
  refreshCostView = roleA.refreshCostView;
  const roleD = createRoleDController({ state, refreshSnapshot, drawAll });
  setInterval(() => {
    if (state.role === 'A') void roleA.refreshLive(boardA);
  }, 2500);

  root.addEventListener('pointerdown', () => { state.uiLockUntil = Date.now() + 650; }, true);
  root.addEventListener('input', () => { state.uiLockUntil = Date.now() + 1400; }, true);
  document.getElementById('b-global-popup')?.addEventListener('pointerdown', () => { state.uiLockUntil = Date.now() + 650; }, true);

  function draw(fromSnapshot = false) {
    try {
      const is2DBoard = state.role === 'A' || state.role === 'D';
      bottom.style.display = is2DBoard ? 'none' : 'flex';
      renderGlobalBPopup(fromSnapshot);
      // 输入表单焦点、虚拟摇杆拖拽/操控中、A/D宽屏工作台或刚点按时，不重建 DOM，避免丢失焦点或打断交互
      const activeTag = document.activeElement?.tagName;
      const inForm = (activeTag === 'INPUT' || activeTag === 'SELECT') && root.contains(document.activeElement);
      const wbOpen = document.getElementById('wb-modal')?.classList.contains('open');
      const isAView = state.role === 'A';
      const isDView = state.role === 'D';
      const isCForm = state.role === 'C' && state.cLiveFormOpen;
      const activeB = state.role === 'B' ? getActiveBDrone() : null;
      const isBManualDom = state.role === 'B' && !!state.manualId && activeB?.id === state.manualId;
      const isBJoyBusy = state.role === 'B' && (state.manualJoyDragging || manualKeys.size > 0 || isBManualDom);

      if (fromSnapshot && (inForm || wbOpen || isAView || isDView || isCForm || isBJoyBusy || Date.now() < state.uiLockUntil)) {
        if (state.role === 'B' && right.querySelector('[data-b-tel]')) {
          updateBTelemetryInPlace(right, Date.now() >= state.uiLockUntil ? left : null);
        }
        if (!is2DBoard) renderBottom();
        return;
      }

      const lScroll = left.scrollTop;
      const rScroll = right.scrollTop;
      if (state.role === 'A') {
        roleA.renderBoard(boardA);
      } else if (state.role === 'C') {
        renderC(left, right);
      } else if (state.role === 'B') {
        renderB(left, right);
      } else {
        roleD.renderBoard(boardD);
      }
      left.scrollTop = lScroll;
      right.scrollTop = rScroll;
      if (!is2DBoard) renderBottom();
    } catch (e) {
      console.warn('panel draw fail', e);
    }
  }

  function renderBottom() {
    if (!bottom) return;
    bottom.innerHTML = '';
    const snap = state.snapshot || {};
    if (state.role === 'C') {
      const mm = snap.matchMetrics || { lastElapsedMs: 1, avgElapsedMs: 1 };
      const stats = [
        ['在飞架次', snap.moving ?? 0],
        ['已派单', snap.dispatched ?? 0],
        ['已完成', snap.completed ?? 0],
        ['撮合耗时', `${mm.lastElapsedMs} ms`],
        ['订单数', state.orders.length],
      ];
      for (const [k, v] of stats) {
        const cell = el('div', 'bstat');
        cell.append(el('b', '', String(v)));
        cell.append(el('span', '', k));
        bottom.append(cell);
      }
      return;
    }

    if (state.role === 'A') {
      if (!state.cost || !state.cost.param) return;
      const c = calcCost(state.cost.param);
      const cell = el('div', 'bstat');
      cell.append(el('b', c.margin >= 0 ? 'ok' : 'bad', fmt(c.margin, 1)));
      cell.append(el('span', '', '单次盈亏(元)'));
      bottom.append(cell);

      const cell2 = el('div', 'bstat');
      cell2.append(el('b', '', fmt(c.breakeven)));
      cell2.append(el('span', '', '保本架次'));
      bottom.append(cell2);

      const status = el('div', 'save-state');
      const map = { idle: '参数未改动', saving: '保存中…', saved: '已写入数据库', error: '保存失败，检查后端' };
      status.textContent = map[saveState] || '';
      status.classList.toggle('bad', saveState === 'error');
      bottom.append(status);

      const btn = el('button', 'cmd inline', '还原基线');
      btn.addEventListener('click', resetCost);
      bottom.append(btn);
      return;
    }

    if (state.role === 'B') {
      const active = getActiveBDrone();
      if (!active) return;

      const bar = el('div', 'ctrl-bar');
      const mkBtn = (label, cmd, kind) => {
        const b = el('button', 'ctrl' + (kind ? ' ' + kind : ''), label);
        b.addEventListener('click', async () => {
          b.classList.add('flash');
          await sendCmd(active.id, cmd);
          setTimeout(() => b.classList.remove('flash'), 220);
          await refreshSnapshot();
          drawAll();
        });
        bar.append(b);
      };
      mkBtn('运行/恢复', 'resume', 'go');
      mkBtn('悬停暂停', 'pause');
      mkBtn('自动返航', 'return');
      mkBtn('稳定降落', 'land');
      mkBtn('切换航线', 'reroute');
      mkBtn('故障复位', 'reset');
      mkBtn('紧急停止', 'estop', 'danger');
      bottom.append(bar);

      const tag = el('div', 'ctrl-tag');
      tag.textContent = active.id + ' · ' + (KIND_STATUS[active.status] || active.status);
      bottom.append(tag);
      return;
    }

    const rows = [
      ['订单总数', state.orders.length],
      ['已完成', snap.completed ?? 0],
      ['在飞', snap.moving ?? 0],
    ];
    for (const [k, v] of rows) {
      const cell = el('div', 'bstat');
      cell.append(el('b', '', String(v)));
      cell.append(el('span', '', k));
      bottom.append(cell);
    }
  }

  function refreshBottom() {
    try {
      renderBottom();
    } catch (e) {
      /* ignore */
    }
  }

  async function load(retry = 0) {
    try {
      const needCost = canRole('A') || canRole('C') || canRole('D');
      const [cost, orders, capacity, cfgRes, vpRes] = await Promise.all([
        needCost ? fetch('/api/cost', { cache: 'no-store' }).then((r) => r.json()) : Promise.resolve(null),
        fetch('/api/orders?limit=20', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/capacity', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/vertiports', { cache: 'no-store' }).then((r) => r.json()),
      ]);
      state.cost = cost && cost.param ? cost : null;
      state.orders = orders.orders || [];
      state.capacity = capacity;
      state.cfg = cfgRes.config || null;
      state.ports = (vpRes.vertiports || []).filter((p) => p.role !== 'standby');
      state.fleetSize = Number(cfgRes.config?.['fleet.size'] || 4);
      await Promise.all([
        canRole('D') ? refreshReport() : Promise.resolve(),
        canRole('A') ? refreshAExtras() : Promise.resolve(),
      ]);
    } catch (e) {
      console.warn('panel load fail', e);
    }
    if (!state.cost && (canRole('A') || canRole('C') || canRole('D')) && retry < 3) {
      setTimeout(() => load(retry + 1), 1500);
    }
    draw();
    return load;
  }

  drawHook = () => draw(false);
  refreshBottomHook = renderBottom;

  window.addEventListener('keydown', (e) => {
    if ((e.code === 'KeyF' || e.code === 'Escape') && state.bCamMode) {
      state.bCamMode = null;
      draw(false);
    }
  });

  window.addEventListener('twin:select', (e) => {
    state.selectedDrone = e?.detail?.id || null;
    if (state.selectedDrone && e?.detail?.fromScene) {
      openDroneDetailModal(state.selectedDrone);
    }
    draw();
  });

  window.addEventListener('twin:follow-changed', (e) => {
    const mode = e?.detail?.mode || null;
    if (state.bCamMode !== mode) {
      state.bCamMode = mode;
      draw(false);
    }
  });

  window.addEventListener('twin:village-select', (e) => {
    if (!e?.detail) return;
    state.selectedVillage = e.detail;
    if (state.role === 'A') {
      refreshAExtras().then(draw);
    } else {
      draw();
    }
  });

  const ROLE_TITLES = {
    A: 'A 岗 · 物流与经营数据分析台',
    B: 'B 岗 · 飞手作业与地面指挥操控台',
    C: 'C 岗 · 智能调度撮合中心',
    D: 'D 岗 · 平台运营总控台',
  };
  let hasInitializedRole = false;
  let roleAnimTimer = null;
  let bannerTimer = null;

  function syncRoleGlider(role) {
    const tabsWrap = document.getElementById('role-tabs');
    const glider = document.getElementById('role-tab-glider');
    const activeTab = document.querySelector(`.role-tab[data-role="${role}"]`);
    if (!tabsWrap || !glider || !activeTab) return;
    tabsWrap.classList.add('has-glider');
    glider.style.width = `${activeTab.offsetWidth}px`;
    glider.style.transform = `translateX(${activeTab.offsetLeft}px)`;
    glider.style.opacity = '1';
  }

  window.addEventListener('resize', () => syncRoleGlider(state.role));

  function setRole(role) {
    if (allowedRoles.length && !canRole(role)) {
      role = allowedRoles[0];
    }
    const prevRole = state.role;
    const isInteractiveSwitch = hasInitializedRole && prevRole !== role;
    hasInitializedRole = true;

    state.role = role;
    root.dataset.role = role;
    document.body.dataset.role = role;
    document.title = ROLE_TITLES[role] || '低空物流调度孪生';

    if (location.pathname === '/' || location.pathname === '/index.html') {
      const targetUrl = role === 'C' ? '/' : `/?role=${role}`;
      if (location.pathname + location.search !== targetUrl) {
        history.replaceState(null, '', targetUrl);
      }
    }

    document.querySelectorAll('.role-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.role === role);
    });
    syncRoleGlider(role);
    requestAnimationFrame(() => syncRoleGlider(role));

    if (isInteractiveSwitch) {
      root.classList.remove('role-animating');
      void root.offsetWidth;
      root.classList.add('role-animating');
      clearTimeout(roleAnimTimer);
      roleAnimTimer = setTimeout(() => root.classList.remove('role-animating'), 450);

      const banner = document.getElementById('role-switch-banner');
      if (banner) {
        banner.textContent = `已切换 · ${ROLE_TITLES[role] || role + ' 岗'}`;
        banner.classList.add('show');
        clearTimeout(bannerTimer);
        bannerTimer = setTimeout(() => banner.classList.remove('show'), 1100);
      }
    }

    if (role === 'A') Promise.all([refreshAExtras(), roleA.loadMonitor()]).then(() => draw(false));
    if (role === 'D') roleD.loadDashboardData().then(() => draw(false));
    if (role === 'C') refreshOrders().then(() => draw(false));
    if (role === 'B') fetch('/api/b/maint-advice', { cache: 'no-store' }).then((r) => r.json()).then((j) => { state.bMaintAdvice = j.advice || []; draw(false); }).catch(() => {});
    draw();
  }

  document.querySelectorAll('.role-tab').forEach((tab) => {
    tab.addEventListener('click', () => setRole(tab.dataset.role));
  });

  document.getElementById('wb-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'wb-modal') e.target.classList.remove('open');
  });

  load();

  let lastDraw = 0;
  return {
    setSnapshot(snap) {
      state.snapshot = snap;
      if (state.role === 'D') roleD.refreshLive();
      const now = performance.now();
      const interval = state.role === 'B' && state.manualId ? 100 : 500;
      if (now - lastDraw < interval) return;
      lastDraw = now;
      draw(true);
    },
    setRole,
    refresh: load,
    get role() {
      return state.role;
    },
  };
}



















