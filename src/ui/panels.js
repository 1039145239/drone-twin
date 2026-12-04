// 四岗位面板协调器：同一份世界状态，四个独立岗位视图
import { createRoleAController } from './roleA.js';
import { createRoleDController } from './roleD.js';
import {
  $,
  state,
  el,
  fmt,
  calcCost,
  KIND_STATUS,
  getSaveState,
  setDrawHook,
  setRefreshBottomHook,
  setRefreshCostViewHook,
  drawAll,
  refreshAExtras,
  refreshOrders,
  refreshSnapshot,
  refreshReport,
  scheduleSave,
  resetCost,
  openDroneDetailModal,
  pickFromPool,
  sendCmd,
  getActiveBDrone,
} from './panelState.js';
import { renderC } from './roleC.js';
import {
  renderB,
  updateBTelemetryInPlace,
  isManualKeysActive,
} from './roleB.js';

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
  setRefreshCostViewHook(roleA.refreshCostView);
  const roleD = createRoleDController({ state, refreshSnapshot, drawAll });
  setInterval(() => {
    if (state.role === 'A') void roleA.refreshLive(boardA);
  }, 2500);

  root.addEventListener('pointerdown', () => { state.uiLockUntil = Date.now() + 650; }, true);
  root.addEventListener('input', () => { state.uiLockUntil = Date.now() + 1400; }, true);

  function draw(fromSnapshot = false) {
    try {
      const is2DBoard = state.role === 'A' || state.role === 'D';
      bottom.style.display = is2DBoard ? 'none' : 'flex';
      // 输入表单焦点、虚拟摇杆拖拽/操控中、A/D宽屏工作台或刚点按时，不重建 DOM，避免丢失焦点或打断交互
      const activeTag = document.activeElement?.tagName;
      const inForm = (activeTag === 'INPUT' || activeTag === 'SELECT') && root.contains(document.activeElement);
      const wbOpen = Boolean(document.querySelector('.wb-modal.open'));
      const isAView = state.role === 'A';
      const isDView = state.role === 'D';
      const isCForm = state.role === 'C' && state.cLiveFormOpen;
      const activeB = state.role === 'B' ? getActiveBDrone() : null;
      const isBManualDom = state.role === 'B' && !!state.manualId && activeB?.id === state.manualId;
      const isBJoyBusy = state.role === 'B' && (state.manualJoyDragging || isManualKeysActive() || isBManualDom);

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
      status.textContent = map[getSaveState()] || '';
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

  setDrawHook(() => draw(false));
  setRefreshBottomHook(renderBottom);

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

  window.addEventListener('twin:open-b-receipt', (e) => {
    const droneId = e?.detail?.droneId;
    if (state.role !== 'B') setRole('B');
    if (droneId && state.selectedDrone !== droneId) pickFromPool(droneId);
  });

  window.addEventListener('twin:refresh-panel', () => {
    refreshSnapshot().then(() => draw(false));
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
    window.dispatchEvent(new CustomEvent('twin:role-changed', { detail: { role } }));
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
