// 小程序端共享状态、API 封装、提示框与跨模块回调钩子
export const TOKEN_KEY = 'yunyi.miniapp.token';
export const PILOT_PHONE_KEY = 'yunyi.pilot.phone';

export const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  authMode: 'password', // 'password' | 'code' | 'register' | 'reset'
  pendingAction: null,
  home: null,
  orders: [],
  stats: {},
  liveDrones: {},
  trackOrderId: null,
  trackData: null,
  trackMode: 'overview',
  filter: 'all',
  tab: 'home',
  form: {
    serviceType: 'lift',
    fromPort: 'P04',
    toPort: 'P05',
    plotName: '',
    weightKg: 40,
    acreage: 12,
    crop: '鲜果农产品',
    schedule: '立即出发',
    payMode: 'wechat',
    priority: 'normal',
    remark: '',
  },
  plots: [],
};

export const CROPS_BY_SVC = {
  lift: ['鲜果农产品', '化肥农资', '农机具', '冷链生鲜'],
  spray: ['柑橘果树', '水稻', '大棚蔬菜', '玉米油菜'],
  spread: ['复合颗粒肥', '尿素追肥', '有机肥', '水稻直播'],
  patrol: ['果园病虫害巡检', '水稻长势巡田', '大棚墒情监测', '山地农田普查'],
  downlink: ['种子', '饲料', '农具配件', '急需药品'],
};

export const $ = (s) => document.querySelector(s);
export const $$ = (s) => [...document.querySelectorAll(s)];
export const escHtml = (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export const PRESETS = {
  'citrus-spray': { serviceType: 'spray', toPort: 'P05', plotName: '五谷台柑橘园', acreage: 15, crop: '柑橘果树', weightKg: 35 },
  'fruit-lift': { serviceType: 'lift', fromPort: 'P06', toPort: 'P04', weightKg: 50, crop: '鲜果农产品' },
  'rice-spread': { serviceType: 'spread', toPort: 'P07', plotName: '界牌村水田北片', acreage: 20, crop: '复合颗粒肥', weightKg: 60 },
  'orchard-patrol': { serviceType: 'patrol', toPort: 'P08', plotName: '刘家庙村柑橘果园', acreage: 18, crop: '果园病虫害巡检', weightKg: 5 },
  'village-downlink': { serviceType: 'downlink', fromPort: 'P04', toPort: 'P06', weightKg: 5, crop: '种子' },
};

export const hooks = {
  renderMineProfile: null,
  syncCreditCapability: null,
  startLiveStream: null,
  closeStreamEs: null,
  openAuthSheet: null,
  loadOrders: null,
  openOrderSheet: null,
  payMiniappOrder: null,
};

export function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

export function showModal(title, html) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modalSheet').classList.add('open');
}

export function clearSession(resetTab = true) {
  state.token = '';
  state.user = null;
  state.plots = [];
  state.orders = [];
  state.stats = {};
  localStorage.removeItem(TOKEN_KEY);
  hooks.closeStreamEs?.();
  $('#liveBanner').style.display = 'none';
  $('#tabOrderBadge').classList.remove('show');
  $('#kpiTotal').textContent = '0';
  $('#kpiCredit').textContent = '¥0';
  $('#kpiAcres').textContent = '0亩';
  $('#creditBadge').style.display = 'none';
  hooks.renderMineProfile?.();
  hooks.syncCreditCapability?.();
  if (resetTab && (state.tab === 'orders' || state.tab === 'mine')) {
    switchTab('home');
  }
}

export function setSession(token, user, plots) {
  state.token = token || '';
  if (state.token) localStorage.setItem(TOKEN_KEY, state.token);
  else localStorage.removeItem(TOKEN_KEY);
  state.user = user || null;
  if (Array.isArray(plots)) state.plots = plots;
  hooks.renderMineProfile?.();
  hooks.syncCreditCapability?.();
  if (state.token) hooks.startLiveStream?.();
}

export function requireLogin(cb) {
  if (state.user && state.token) {
    cb();
    return;
  }
  state.pendingAction = cb;
  hooks.openAuthSheet?.('password');
}

export function switchTab(tab) {
  if ((tab === 'orders' || tab === 'mine') && !state.user) {
    requireLogin(() => switchTab(tab));
    return;
  }
  state.tab = tab;
  const vp = document.querySelector('.viewport');
  if (vp) vp.scrollTop = 0;
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + tab));
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#navTitle').textContent = tab === 'home' ? '云翼农飞' : tab === 'orders' ? '我的订单' : '个人中心';
  if (tab === 'orders' || tab === 'mine') hooks.loadOrders?.();
}

export async function api(url, opts = {}) {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
  const target = window.DroneStreamBus && typeof url === 'string' && url.startsWith('/api')
    ? window.DroneStreamBus.apiOriginUrl(url)
    : url;
  const headers = { ...(opts.headers || {}) };
  if (state.token && !headers.Authorization) {
    headers.Authorization = 'Bearer ' + state.token;
  }
  try {
    const res = await fetch(target, { ...opts, headers, signal: opts.signal || ctrl.signal });
    const data = await res.json();
    if (res.status === 401 && !opts.skipAuthReset) {
      clearSession(false);
    }
    if (!res.ok) throw Object.assign(new Error(data.error || '请求失败'), { status: res.status });
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw e;
  } finally {
    clearTimeout(tid);
  }
}
