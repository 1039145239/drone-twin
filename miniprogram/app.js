const TOKEN_KEY = 'yunyi_miniapp_token';

App({
  globalData: {
    apiBase: 'http://127.0.0.1:5181/api',
    role: 'farmer',
    token: '',
    user: null,
    plots: [],
    pendingAction: null,
    location: '彭城坝低空农服示范区',
  },

  onLaunch() {
    const token = wx.getStorageSync(TOKEN_KEY) || '';
    this.globalData.token = token;
  },

  isLoggedIn() {
    return !!(this.globalData.token && this.globalData.user);
  },

  setSession(token, user, plots) {
    this.globalData.token = token || '';
    if (this.globalData.token) wx.setStorageSync(TOKEN_KEY, this.globalData.token);
    else wx.removeStorageSync(TOKEN_KEY);
    this.globalData.user = user || null;
    if (Array.isArray(plots)) this.globalData.plots = plots;
  },

  clearSession() {
    this.globalData.token = '';
    this.globalData.user = null;
    this.globalData.plots = [];
    wx.removeStorageSync(TOKEN_KEY);
  },

  requireLogin(cb) {
    if (this.isLoggedIn()) {
      if (typeof cb === 'function') cb();
      return true;
    }
    this.globalData.pendingAction = typeof cb === 'function' ? cb : null;
    wx.navigateTo({ url: '/pages/login/login' });
    return false;
  },
});
