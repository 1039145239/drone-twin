// 四岗位面板协调器：同一份世界状态，四个独立岗位视图
import { createRoleDController } from './roleD.js';
import {
  $,
  state,
  el,
  setDrawHook,
  setRefreshBottomHook,
  drawAll,
  refreshAExtras,
  refreshSnapshot,
  refreshReport,
  openDroneDetailModal,
  pickFromPool,
} from './panelState.js';
import { twinStore } from '../react/mountReact.tsx';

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
  const legacyLeft = $('#legacy-panel-left', root) || left;
  const legacyRight = $('#legacy-panel-right', root) || right;
  const legacyBottom = $('#legacy-panel-bottom', root) || bottom;
  const legacyBoardD = $('#legacy-board-d', root) || $('#board-d', root);
  const roleD = createRoleDController({ state, refreshSnapshot, drawAll });

  root.addEventListener('pointerdown', () => { state.uiLockUntil = Date.now() + 650; }, true);
  root.addEventListener('input', () => { state.uiLockUntil = Date.now() + 1400; }, true);

  function draw(fromSnapshot = false) {
    try {
      const is2DBoard = state.role === 'A' || state.role === 'D';
      bottom.style.display = is2DBoard ? 'none' : 'flex';
      if (state.role === 'C' || state.role === 'B' || state.role === 'A') {
        legacyLeft.innerHTML = '';
        legacyRight.innerHTML = '';
        legacyBottom.innerHTML = '';
        return;
      }
      // D 岗宽屏工作台保留期间由 roleD controller 控制刷新
      const activeTag = document.activeElement?.tagName;
      const inForm = (activeTag === 'INPUT' || activeTag === 'SELECT') && root.contains(document.activeElement);
      const wbOpen = Boolean(document.querySelector('.wb-modal.open'));
      const isDView = state.role === 'D';

      if (fromSnapshot && (inForm || wbOpen || isDView || Date.now() < state.uiLockUntil)) {
        if (!is2DBoard) renderBottom();
        return;
      }

      const lScroll = left.scrollTop;
      const rScroll = right.scrollTop;
      roleD.renderBoard(legacyBoardD);
      left.scrollTop = lScroll;
      right.scrollTop = rScroll;
      if (!is2DBoard) renderBottom();
    } catch (e) {
      console.warn('panel draw fail', e);
    }
  }

  function renderBottom() {
    if (!legacyBottom) return;
    legacyBottom.innerHTML = '';
    const snap = state.snapshot || {};
    if (state.role === 'C' || state.role === 'B' || state.role === 'A') return;

    const rows = [
      ['订单总数', state.orders.length],
      ['已完成', snap.completed ?? 0],
      ['在飞', snap.moving ?? 0],
    ];
    for (const [k, v] of rows) {
      const cell = el('div', 'bstat');
      cell.append(el('b', '', String(v)));
      cell.append(el('span', '', k));
      legacyBottom.append(cell);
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
      twinStore.setOrders(state.orders);
      twinStore.setPorts(state.ports);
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

    if (role === 'D') roleD.loadDashboardData().then(() => draw(false));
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
