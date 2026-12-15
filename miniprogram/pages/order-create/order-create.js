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
    downlinkOptions: ['种子', '饲料', '农具配件', '急需药品'],
    payMode: 'wechat',
    priority: 'normal',
    remark: '',
    estAmount: 225,
    estDesc: '',
    canCredit: false,
    creditLimit: 2000,
    availableCredit: 0,
    overdueCount: 0,
    overdueAmount: 0,
    showPayDialog: false,
    creditTip: '暂未开通先用后付',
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
    const defaultCrop =
      svc === 'downlink'
        ? '种子'
        : svc === 'patrol'
          ? '果园病虫害巡检'
          : svc === 'lift'
            ? '鲜果农产品'
            : svc === 'spread'
              ? '复合颗粒肥'
              : '柑橘果树';
    this.setData({
      serviceType: svc,
      acreage: Math.max(3, Number(options.acreage || (svc === 'patrol' ? 18 : 12))),
      weightKg: svc === 'downlink'
        ? Math.max(1, Math.min(15, Number(options.weightKg || 5)))
        : Math.max(5, Math.min(95, Number(options.weightKg || 40))),
      plotName: options.plotName ? decodeURIComponent(options.plotName) : '',
      crop: options.crop ? decodeURIComponent(options.crop) : defaultCrop,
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
    const svc = e.currentTarget.dataset.svc;
    const patch = { serviceType: svc };
    if (svc === 'downlink') {
      patch.weightKg = Math.max(1, Math.min(15, this.data.weightKg > 15 ? 5 : this.data.weightKg));
      if (!this.data.downlinkOptions.includes(this.data.crop)) patch.crop = '种子';
    } else if (svc === 'patrol') {
      patch.crop = '果园病虫害巡检';
    } else if (svc === 'lift' && this.data.weightKg < 5) {
      patch.weightKg = 30;
    }
    this.setData(patch, () => this.recalc());
  },
  onDownlinkCropPick(e) {
    this.setData({ crop: e.currentTarget.dataset.val });
  },
  onFromPick(e) { this.setData({ fromIdx: Number(e.detail.value) }, () => this.recalc()); },
  onToPick(e) { this.setData({ toIdx: Number(e.detail.value) }, () => this.recalc()); },
  onPlotInput(e) { this.setData({ plotName: e.detail.value }); },
  onCropInput(e) { this.setData({ crop: e.detail.value }); },
  onRemarkInput(e) { this.setData({ remark: e.detail.value }); },
  async onShow() {
    try {
      const me = await api.getMe();
      const app = getApp();
      app.setSession(app.globalData.token, me.user, me.plots || []);
      app.globalData.credit = me.credit || null;
    } catch (e) {}
    this.syncCreditState();
  },

  syncCreditState() {
    const app = getApp();
    const user = app.globalData.user;
    const credit = app.globalData.credit;
    const canCredit = credit ? Boolean(credit.canCredit) : !!(user && user.canCredit);
    const creditTip =
      credit?.creditDenyReason ||
      (user && user.certStatus === 'pending'
        ? '实名认证正在审核中，暂未开通先用后付'
        : '暂未开通先用后付');
    this.setData({
      canCredit,
      creditLimit: Number(credit?.creditLimit ?? user?.creditLimit ?? 2000),
      availableCredit: Number(credit?.availableCredit ?? user?.availableCredit ?? 0),
      overdueCount: Number(credit?.overdueCount ?? user?.overdueCount ?? 0),
      overdueAmount: Number(credit?.overdueAmount ?? user?.overdueAmount ?? 0),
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
    const isDownlink = this.data.serviceType === 'downlink';
    const w = isDownlink
      ? Math.max(1, Math.min(15, this.data.weightKg + Number(e.currentTarget.dataset.d)))
      : Math.max(5, Math.min(95, this.data.weightKg + Number(e.currentTarget.dataset.d)));
    this.setData({ weightKg: w }, () => this.recalc());
  },
  onAcreStep(e) {
    const a = Math.max(3, Math.min(200, this.data.acreage + Number(e.currentTarget.dataset.d)));
    this.setData({ acreage: a }, () => this.recalc());
  },

  recalc() {
    const { serviceType, weightKg, acreage, priority, ports, fromIdx, toIdx } = this.data;
    const p1 = ports[fromIdx];
    const p2 = ports[toIdx];
    let km = 8.4;
    if (p1 && p2) {
      const R = 6371000;
      const rad = Math.PI / 180;
      const dLat = (Number(p2.lat) - Number(p1.lat)) * rad;
      const dLon = (Number(p2.lon) - Number(p1.lon)) * rad;
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(Number(p1.lat) * rad) * Math.cos(Number(p2.lat) * rad) * Math.sin(dLon / 2) ** 2;
      km = Number((((2 * R * Math.asin(Math.sqrt(a))) / 1000) * 4.2).toFixed(2));
    }
    const billedAcres = Math.max(3, Number(acreage || 0));
    let amt = 0;
    let desc = '';
    if (serviceType === 'lift') {
      amt = 50 + Math.max(0, weightKg - 5) * 5 + Math.max(0, km - 3) * 7 + (priority === 'urgent' ? 25 : 0);
      desc = `起步¥50(含5kg) + 载重${weightKg}kg + 航距${km.toFixed(1)}km`;
    } else if (serviceType === 'downlink') {
      const billedKg = Math.max(1, Math.min(15, weightKg || 5));
      amt = 15 + Math.max(0, billedKg - 3) * 2 + (priority === 'urgent' ? 15 : 0);
      desc = `回程顺路搭载 · 起步¥15(含3kg) + ${billedKg}kg普惠下行`;
    } else if (serviceType === 'patrol') {
      amt = 20 + billedAcres * 5 + (priority === 'urgent' ? 25 : 0);
      desc = `巡田调度¥20 + ${billedAcres}亩 × ¥5/亩`;
    } else if (serviceType === 'spray') {
      amt = 30 + billedAcres * 14 + (priority === 'urgent' ? 25 : 0);
      desc = `调度费¥30 + ${billedAcres}亩 × ¥14/亩`;
    } else {
      amt = 25 + billedAcres * 11 + (priority === 'urgent' ? 25 : 0);
      desc = `调度费¥25 + ${billedAcres}亩 × ¥11/亩`;
    }
    this.setData({ estAmount: Math.round(amt), estDesc: desc });
  },

  onSubmit() {
    if (this.data.submitting) return;
    if (this.data.overdueCount > 0) {
      wx.showModal({
        title: '存在逾期未付款账单',
        content: `您有 ${this.data.overdueCount} 笔逾期账单（欠款 ¥${this.data.overdueAmount.toFixed(2)}），结清欠款前不能下新单，是否前往个人中心结账？`,
        confirmText: '前往结账',
        success: (r) => {
          if (r.confirm) wx.switchTab({ url: '/pages/mine/mine' });
        },
      });
      return;
    }
    this.setData({ showPayDialog: true });
  },

  closePayDialog() {
    this.setData({ showPayDialog: false });
  },
  noop() {},

  async confirmPayChoice(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === 'credit' && !this.data.canCredit) {
      wx.showToast({ title: this.data.creditTip || '暂未开通先用后付', icon: 'none' });
      return;
    }
    this.setData({ showPayDialog: false, payMode: mode, submitting: true });
    try {
      const from = this.data.ports[this.data.fromIdx];
      const to = this.data.ports[this.data.toIdx];
      const isPointToPoint = this.data.serviceType === 'lift' || this.data.serviceType === 'downlink';
      const res = await api.createOrder({
        serviceType: this.data.serviceType,
        fromPort: isPointToPoint && from ? from.id : 'P04',
        toPort: to ? to.id : 'P05',
        plotName: isPointToPoint ? (to ? to.name : '') : (this.data.plotName || (to ? to.name : '')),
        weightKg: this.data.weightKg,
        acreage: this.data.acreage,
        crop: this.data.crop,
        payMode: mode,
        priority: this.data.priority,
        remark: this.data.remark,
      });
      wx.showToast({
        title: mode === 'wechat' ? '已下单，请立即支付' : '先用后付已派单（完工生账单）',
        icon: 'success',
      });
      const newId = res && res.order && res.order.id;
      setTimeout(() => {
        if (newId && mode !== 'wechat') {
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
