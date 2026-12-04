// 四岗位面板协调器：管理岗位切换动画、权限可见性，并将实时快照与初期基础数据同步至 React Store
import { twinStore } from '../react/mountReact.tsx';

export function mountPanels(root, authUser = null) {
  const allowedRoles = authUser?.isSuper
    ? ['A', 'B', 'C', 'D']
    : ['A', 'B', 'C', 'D'].filter((r) => (authUser?.permissions || []).includes(r));
  const canRole = (r) => allowedRoles.includes(r);
  document.querySelectorAll('.role-tab[data-role]').forEach((tab) => {
    tab.style.display = canRole(tab.dataset.role) ? '' : 'none';
  });

  const bottom = root.querySelector('#panel-bottom');
  let curRole = 'C';
  let hasInitializedRole = false;
  let roleAnimTimer = null;
  let bannerTimer = null;

  const ROLE_TITLES = {
    A: 'A 岗 · 物流与经营数据分析台',
    B: 'B 岗 · 飞手作业与地面指挥操控台',
    C: 'C 岗 · 智能调度撮合中心',
    D: 'D 岗 · 平台运营总控台',
  };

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

  window.addEventListener('resize', () => syncRoleGlider(curRole));

  function setRole(role) {
    if (allowedRoles.length && !canRole(role)) {
      role = allowedRoles[0];
    }
    const prevRole = curRole;
    const isInteractiveSwitch = hasInitializedRole && prevRole !== role;
    hasInitializedRole = true;

    curRole = role;
    root.dataset.role = role;
    document.body.dataset.role = role;
    window.dispatchEvent(new CustomEvent('twin:role-changed', { detail: { role } }));
    document.title = ROLE_TITLES[role] || '低空物流调度孪生';

    if (bottom) {
      bottom.style.display = role === 'A' || role === 'D' ? 'none' : 'flex';
    }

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
  }

  async function load() {
    try {
      const [orders, vpRes] = await Promise.all([
        fetch('/api/orders?limit=25', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/vertiports', { cache: 'no-store' }).then((r) => r.json()),
      ]);
      twinStore.setOrders(orders.orders || []);
      twinStore.setPorts((vpRes.vertiports || []).filter((p) => p.role !== 'standby'));
    } catch (e) {
      console.warn('panel load fail', e);
    }
  }

  window.addEventListener('twin:select', (e) => {
    const id = e?.detail?.id || null;
    if (id && e?.detail?.fromScene) {
      twinStore.openDroneDetailModal(id);
    }
  });

  window.addEventListener('twin:open-b-receipt', (e) => {
    const droneId = e?.detail?.droneId;
    if (curRole !== 'B') setRole('B');
    if (droneId && twinStore.getState().selectedDroneId !== droneId) {
      twinStore.pickDrone(droneId);
    }
  });

  document.querySelectorAll('.role-tab').forEach((tab) => {
    tab.addEventListener('click', () => setRole(tab.dataset.role));
  });

  void load();

  return {
    setSnapshot() {
      // Snapshots are consumed reactively via twinStore.setSnapshot in main.js
    },
    setRole,
    refresh: load,
    get role() {
      return curRole;
    },
  };
}
