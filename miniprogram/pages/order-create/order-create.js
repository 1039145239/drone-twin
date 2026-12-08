const api = require('../../utils/api');

Page({
  data: {
    serviceType: 'lift',
    ports: [],
    fromIdx: 3,
    toIdx: 4,
    plotName: '',
    weightKg: 40,
    acreage: 12,
    crop: '鲜果农产品',
    payMode: 'wechat',
    priority: 'normal',
    remark: '',
    estAmount: 255,
    estDesc: '',
    canCredit: false,
    creditTip: '需在「我的」完成实名认证并经 A/D 岗审核后方可挂账',
    submitting: false,
  },

  async onLoad(options) {
    const app = getApp();
    if (!app.isLoggedIn()) {
      wx.redirectTo({ url: '/pages/login/login' });
      return;
    }
    if (app.globalData.user?.certStatus !== 'approved') {
      try {
        const me = await api.getMe();
        app.setSession(app.globalData.token, me.user, me.plots || []);
      } catch (e) {}
    }
    if (app.globalData.user?.certStatus !== 'approved') {
      wx.showModal({
        title: '需先完成实名认证',
        content: '未通过实名认证暂不能下单，请前往「我的」提交并等待审核。',
        showCancel: false,
        success: () => wx.switchTab({ url: '/pages/mine/mine' }),
      });
      return;
    }
    this.syncCreditState();
    const svc = options.svc || 'lift';
    this.setData({
      serviceType: svc,
      acreage: Number(options.acreage || 12),
      weightKg: Number(options.weightKg || 40),
      plotName: options.plotName ? decodeURIComponent(options.plotName) : '',
      crop: options.crop ? decodeURIComponent(options.crop) : svc === 'lift' ? '鲜果农产品' : '柑橘果树',
    });
    try {
      const home = await api.getHome();
      const ports = home.vertiports || [];
      let fromIdx = Math.max(0, ports.findIndex((p) => p.id === (options.fromPort || 'P04')));
      let toIdx = Math.max(0, ports.findIndex((p) => p.id === (options.toPort || 'P05')));
      this.setData({ ports, fromIdx, toIdx });
    } catch (e) {}
    this.recalc();
  },

  onSvcTap(e) {
    this.setData({ serviceType: e.currentTarget.dataset.svc }, () => this.recalc());
  },
  onFromPick(e) { this.setData({ fromIdx: Number(e.detail.value) }, () => this.recalc()); },
  onToPick(e) { this.setData({ toIdx: Number(e.detail.value) }, () => this.recalc()); },
  onPlotInput(e) { this.setData({ plotName: e.detail.value }); },
  onCropInput(e) { this.setData({ crop: e.detail.value }); },
  onRemarkInput(e) { this.setData({ remark: e.detail.value }); },
  onShow() {
    this.syncCreditState();
  },

  syncCreditState() {
    const user = getApp().globalData.user;
    const canCredit = !!(user && user.canCredit);
    const creditTip = user && user.certStatus === 'pending'
      ? '实名认证正在 A/D 岗审核中，通过后即可使用挂账'
      : '需在「我的」完成实名认证并经 A/D 岗审核后方可挂账';
    this.setData({
      canCredit,
      creditTip,
      payMode: !canCredit && this.data.payMode === 'credit' ? 'wechat' : this.data.payMode,
    });
  },

  onPayPick(e) {
    const val = e.currentTarget.dataset.val;
    if (val === 'credit' && !this.data.canCredit) {
      wx.showToast({ title: this.data.creditTip, icon: 'none' });
      return;
    }
    this.setData({ payMode: val });
  },
  onPrioPick(e) { this.setData({ priority: e.currentTarget.dataset.val }, () => this.recalc()); },

  onWeightStep(e) {
    const w = Math.max(5, Math.min(95, this.data.weightKg + Number(e.currentTarget.dataset.d)));
    this.setData({ weightKg: w }, () => this.recalc());
  },
  onAcreStep(e) {
    const a = Math.max(3, Math.min(200, this.data.acreage + Number(e.currentTarget.dataset.d)));
    this.setData({ acreage: a }, () => this.recalc());
  },

  recalc() {
    const { serviceType, weightKg, acreage, priority } = this.data;
    let amt = serviceType === 'lift'
      ? 80 + Math.max(0, weightKg - 5) * 5
      : serviceType === 'spray'
      ? 30 + acreage * 14
      : 25 + acreage * 11;
    if (priority === 'urgent') amt += 25;
    const desc = serviceType === 'lift' ? `起步¥80 + 载重${weightKg}kg` : `调度费 + ${acreage}亩作业`;
    this.setData({ estAmount: Math.round(amt), estDesc: desc });
  },

  async onSubmit() {
    if (this.data.submitting) return;
    this.setData({ submitting: true });
    try {
      const from = this.data.ports[this.data.fromIdx];
      const to = this.data.ports[this.data.toIdx];
      const isLift = this.data.serviceType === 'lift';
      const res = await api.createOrder({
        serviceType: this.data.serviceType,
        fromPort: isLift && from ? from.id : 'P04',
        toPort: to ? to.id : 'P05',
        plotName: isLift ? (to ? to.name : '') : (this.data.plotName || (to ? to.name : '')),
        weightKg: this.data.weightKg,
        acreage: this.data.acreage,
        crop: this.data.crop,
        payMode: this.data.payMode,
        priority: this.data.priority,
        remark: this.data.remark,
      });
      wx.showToast({ title: this.data.payMode === 'wechat' ? '已下单，请付款' : '已提交订单', icon: 'success' });
      const newId = res && res.order && res.order.id;
      setTimeout(() => {
        if (newId && this.data.payMode !== 'wechat') {
          wx.redirectTo({ url: `/pages/order-track/order-track?id=${encodeURIComponent(newId)}` });
        } else {
          wx.switchTab({ url: '/pages/orders/orders' });
        }
      }, 500);
    } catch (e) {
      wx.showToast({ title: e.message || '下单失败', icon: 'none' });
    } finally {
      this.setData({ submitting: false });
    }
  },
});
