const api = require('../../utils/api');

const CERT_META = {
  approved: { label: '✓ 已实名认证', cls: 'ok', menu: '已认证（可挂账）' },
  pending: { label: '⏳ 审核中', cls: 'pending', menu: 'A/B 岗审核中' },
  rejected: { label: '✗ 被驳回', cls: 'rejected', menu: '重新申报' },
  unverified: { label: '去实名认证', cls: '', menu: '未认证' },
};

Page({
  async queryFleet(e) {
    const id = (e.detail.value?.droneId || '').trim();
    try {
      const { devices } = await api.pilotDevices(id);
      this.setData({ fleet: devices });
    } catch (err) {
      wx.showToast({ title: err.message || '查询失败', icon: 'none' });
    }
  },
  toggleFleet() {
    const open = !this.data.showFleet;
    this.setData({ showFleet: open });
    if (open) this.queryFleet({ detail: { value: {} } });
  },
  data: {
    loggedIn: false,
    user: {},
    avatarChar: '农',
    certLabel: '未登录',
    certClass: '',
    certMenuRight: '请登录',
    plots: [],
    stats: { total: 0, creditCount: 0, creditAmount: 0, totalAcres: 0 },
    credit: null,
    unpaidBills: [],
    profitPeriod: '7d',
    profit: null,
    panel: '',
    certForm: { realName: '', idCard: '', villageName: '彭城坝社区' },
    profForm: { name: '', villageName: '彭城坝社区' },
    plotForm: { name: '', portId: 'P05', crop: '柑橘', acreage: '10' },
  },

  async onShow() {
    const app = getApp();
    if (!app.globalData.token) {
      this.applyGuestState();
      return;
    }
    try {
      const me = await api.getMe();
      app.setSession(app.globalData.token, me.user, me.plots || []);
      app.globalData.credit = me.credit || null;
      this.syncUserView(me.user, me.plots || []);
      const unpaidBills = (me.credit?.bills || []).filter((b) => b.status !== 'paid');
      this.setData({ credit: me.credit || null, unpaidBills });
      const [res, profRes] = await Promise.all([
        api.getOrders(),
        api.getProfit(this.data.profitPeriod || '7d').catch(() => null),
      ]);
      this.setData({ stats: res.stats || {}, profit: profRes?.profit || null });
    } catch (e) {
      this.applyGuestState();
    }
  },

  applyGuestState() {
    this.setData({
      loggedIn: false,
      user: {},
      avatarChar: '登',
      certLabel: '未登录',
      certClass: '',
      certMenuRight: '请先登录',
      plots: [],
      stats: { total: 0, creditCount: 0, creditAmount: 0, totalAcres: 0 },
      panel: '',
    });
  },

  syncUserView(user, plots) {
    const meta = CERT_META[user.certStatus] || CERT_META.unverified;
    this.setData({
      loggedIn: true,
      user,
      avatarChar: (user.name || '农').slice(0, 1),
      certLabel: meta.label,
      certClass: meta.cls,
      certMenuRight: meta.menu,
      plots,
    });
  },

  ensureAuth(cb) {
    return getApp().requireLogin(cb);
  },

  onHeroTap() {
    if (!this.data.loggedIn) wx.navigateTo({ url: '/pages/login/login' });
    else this.onProfileTap();
  },

  async onProfitPeriodTap(e) {
    const p = e.currentTarget.dataset.p || '7d';
    this.setData({ profitPeriod: p });
    try {
      const r = await api.getProfit(p);
      this.setData({ profit: r.profit || null });
    } catch (err) {}
  },

  async onPayBillTap(e) {
    const orderId = e.currentTarget.dataset.id;
    if (!orderId) return;
    try {
      const pay = await api.payOrder(orderId);
      if (pay.paymentStatus === 'succeeded') {
        wx.showToast({ title: '账单已结清', icon: 'success' });
        this.onShow();
        return;
      }
      wx.showModal({
        title: '待付款账单补款',
        content: `确认补付订单 ${orderId} 尾款 ¥${Number(pay.amount).toFixed(2)}？结清后将立即恢复赊账额度与权限。`,
        confirmText: '确认支付',
        success: async (r) => {
          if (!r.confirm) return;
          try {
            await api.confirmPayment(pay.paymentId);
            wx.showToast({ title: '补款成功，额度已恢复', icon: 'success' });
            this.onShow();
          } catch (err) {
            wx.showToast({ title: err.message || '支付失败', icon: 'none' });
          }
        },
      });
    } catch (err) {
      wx.showToast({ title: err.message || '拉起支付失败', icon: 'none' });
    }
  },

  onGoOrders() {
    this.ensureAuth(() => wx.switchTab({ url: '/pages/orders/orders' }));
  },

  onPlotsTap() {
    this.ensureAuth(() => this.setData({ panel: 'plots' }));
  },

  onCertTap() {
    this.ensureAuth(() => {
      const u = this.data.user;
      this.setData({
        panel: 'cert',
        certForm: {
          realName: u.certRealName || '',
          idCard: '',
          villageName: u.villageName || '彭城坝社区',
        },
      });
    });
  },

  onProfileTap() {
    this.ensureAuth(() => {
      const u = this.data.user;
      this.setData({
        panel: 'profile',
        profForm: { name: u.name || '', villageName: u.villageName || '彭城坝社区' },
      });
    });
  },

  closePanel() {
    this.setData({ panel: '' });
  },

  onCertInput(e) {
    this.setData({ [`certForm.${e.currentTarget.dataset.k}`]: e.detail.value });
  },
  onProfInput(e) {
    this.setData({ [`profForm.${e.currentTarget.dataset.k}`]: e.detail.value });
  },
  onPlotInput(e) {
    this.setData({ [`plotForm.${e.currentTarget.dataset.k}`]: e.detail.value });
  },

  async submitCert() {
    const realName = String(this.data.certForm.realName || '').trim();
    const idCard = String(this.data.certForm.idCard || '').trim().toUpperCase();
    const villageName = String(this.data.certForm.villageName || '').trim();
    if (!/^[\u4e00-\u9fa5A-Za-z·]{2,32}$/.test(realName)) {
      wx.showToast({ title: '请填写真实姓名（至少2字）', icon: 'none' });
      return;
    }
    if (!/^\d{17}[\dX]$/.test(idCard)) {
      wx.showToast({ title: '请输入18位有效身份证号', icon: 'none' });
      return;
    }
    const y = Number(idCard.slice(6, 10));
    const m = Number(idCard.slice(10, 12));
    const d = Number(idCard.slice(12, 14));
    const dt = new Date(y, m - 1, d);
    if (y < 1920 || y > 2012 || m < 1 || m > 12 || d < 1 || d > 31 || dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
      wx.showToast({ title: '身份证出生日期无效', icon: 'none' });
      return;
    }
    if (!villageName) {
      wx.showToast({ title: '请填写所属村社', icon: 'none' });
      return;
    }
    try {
      const r = await api.applyCert({ realName, idCard, villageName });
      const app = getApp();
      app.setSession(app.globalData.token, r.user);
      this.syncUserView(r.user, this.data.plots);
      this.setData({ panel: '' });
      wx.showToast({ title: '已提交 A/B 岗审核', icon: 'success' });
    } catch (e) {
      wx.showToast({ title: e.message || '提交失败', icon: 'none' });
    }
  },

  async submitProfile() {
    try {
      const r = await api.updateProfile(this.data.profForm);
      const app = getApp();
      app.setSession(app.globalData.token, r.user);
      this.syncUserView(r.user, this.data.plots);
      this.setData({ panel: '' });
      wx.showToast({ title: '资料已更新' });
    } catch (e) {
      wx.showToast({ title: e.message || '保存失败', icon: 'none' });
    }
  },

  async submitPlot() {
    try {
      const f = this.data.plotForm;
      const r = await api.savePlot({
        name: f.name,
        portId: f.portId || 'P05',
        crop: f.crop || '柑橘',
        acreage: Number(f.acreage || 10),
      });
      const app = getApp();
      app.setSession(app.globalData.token, this.data.user, r.plots || []);
      this.setData({
        plots: r.plots || [],
        plotForm: { name: '', portId: 'P05', crop: '柑橘', acreage: '10' },
      });
      wx.showToast({ title: '已新增地块' });
    } catch (e) {
      wx.showToast({ title: e.message || '添加失败', icon: 'none' });
    }
  },

  async removePlot(e) {
    try {
      const r = await api.deletePlot({ id: e.currentTarget.dataset.id });
      const app = getApp();
      app.setSession(app.globalData.token, this.data.user, r.plots || []);
      this.setData({ plots: r.plots || [] });
      wx.showToast({ title: '已删除' });
    } catch (err) {
      wx.showToast({ title: err.message || '删除失败', icon: 'none' });
    }
  },

  bookPlot(e) {
    const pl = this.data.plots[e.currentTarget.dataset.idx];
    if (!pl) return;
    this.setData({ panel: '' });
    wx.navigateTo({
      url: `/pages/order-create/order-create?svc=spray&toPort=${pl.port}&acreage=${pl.acreage}&plotName=${encodeURIComponent(pl.name)}&crop=${encodeURIComponent(pl.crop)}`,
    });
  },

  async onLogout() {
    try { await api.logout(); } catch (e) {}
    getApp().clearSession();
    this.applyGuestState();
    wx.showToast({ title: '已退出登录', icon: 'none' });
  },

  onSupport() { wx.showToast({ title: '调度热线：400-882-2026', icon: 'none' }); },
  onSwitchPilot() { wx.showModal({ title: '飞手端', content: '飞手接单与设备报备完整功能已在 Web 端（/miniapp）同步上线。', showCancel: false }); },
});
