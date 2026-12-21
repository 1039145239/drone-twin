const api = require('../../utils/api');

Page({
  data: {
    loggedIn: false,
    filter: 'all',
    raw: [],
    list: [],
  },

  onShow() {
    const app = getApp();
    if (!app.globalData.token) {
      this.setData({ loggedIn: false, raw: [], list: [] });
      clearInterval(this._timer);
      return;
    }
    this.setData({ loggedIn: true });
    this.fetchOrders();
    clearInterval(this._timer);
    this._timer = setInterval(() => this.fetchOrders(), 2000);
  },

  onGoLogin() {
    wx.navigateTo({ url: '/pages/login/login' });
  },

  onHide() {
    clearInterval(this._timer);
  },

  onUnload() {
    clearInterval(this._timer);
  },

  async fetchOrders() {
    try {
      const res = await api.getOrders();
      const mapped = (res.orders || []).map((o) => {
        let badgeCls = 'st-d';
        let badgeTxt = '已完成';
        if (o.status === 'land_transfer' || o.isLandTransfer) { badgeCls = 'st-c'; badgeTxt = '🚚 转陆运接驳中'; }
        else if (o.status === 'weather_postponed') { badgeCls = 'st-p'; badgeTxt = '气象停飞 · 等待调度安排'; }
        else if (o.status === 'pending') { badgeCls = 'st-p'; badgeTxt = o.canPay && o.payMode === 'wechat' ? '等待付款' : '待飞手接单'; }
        else if (o.status === 'assigned' || o.status === 'in_flight') { badgeCls = 'st-f'; badgeTxt = '无人机作业中'; }
        else if (o.status === 'cancelled') { badgeCls = 'st-d'; badgeTxt = '已取消'; }
        else if (o.status === 'partial') { badgeCls = 'st-c'; badgeTxt = '合运部分取消 · 待处理'; }
        else if (o.isCreditPending) { badgeCls = 'st-c'; badgeTxt = '挂账待结'; }
        if (o.demoBatch) {
          badgeTxt = o.stageLabel;
          if (o.purposeBlocked) badgeCls = 'purpose-block';
        }
        const isTrackable = !o.demoBatch && (o.isActive || o.status === 'partial');
        const distText = o.distToDestM != null
          ? (o.distToDestM >= 1000 ? `${(o.distToDestM / 1000).toFixed(2)}km` : `${Math.round(o.distToDestM)}m`)
          : '';
        const paymentText = { unpaid: '未付款', pending: '付款待确认', partial: '部分已付', succeeded: '已付款', cancelled: '支付已关闭' }[o.paymentStatus];
        const settlementText = { not_due: '待履约', pending: '待结算', settled: '已结清', cancelled: '结算已关闭', review: '待核对' }[o.settlementStatus];
        const financeText = o.refundStatus === 'succeeded' ? `已退款 ¥${Number(o.refundAmount).toFixed(2)}`
          : [paymentText, settlementText].filter(Boolean).join(' · ');
        return { ...o, badgeCls, badgeTxt, isTrackable, distText, financeText };
      });
      this.setData({ raw: mapped }, () => this.applyFilter());
    } catch (e) {}
  },

  onTrack(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/order-track/order-track?id=${encodeURIComponent(id)}` });
  },

  onFilter(e) {
    this.setData({ filter: e.currentTarget.dataset.f }, () => this.applyFilter());
  },

  applyFilter() {
    const f = this.data.filter;
    const raw = this.data.raw;
    const list = f === 'active'
      ? raw.filter((o) => o.isActive)
      : f === 'credit'
      ? raw.filter((o) => o.isCreditPending || o.isUnpaid)
      : f === 'done'
      ? raw.filter((o) => o.settlementStatus === 'settled')
      : raw;
    this.setData({ list });
  },

  async onPay(e) {
    if (this._paying) return;
    this._paying = true;
    try {
      const pending = await api.payOrder(e.currentTarget.dataset.id);
      if (pending.paymentStatus === 'succeeded') {
        wx.showToast({ title: '已付款' });
        return;
      }
      const confirmed = await new Promise((resolve) => {
        wx.showModal({
          title: '模拟支付', content: `确认支付 ¥${Number(pending.amount).toFixed(2)}？`,
          success: (result) => resolve(result.confirm), fail: () => resolve(false),
        });
      });
      if (!confirmed) return;
      const result = await api.confirmPayment(pending.paymentId);
      if (result.paymentStatus !== 'succeeded') throw new Error('支付仍未完成');
      wx.showToast({ title: '模拟支付成功' });
    } catch (err) { wx.showToast({ title: err.message || '支付失败', icon: 'none' }); }
    finally { this._paying = false; this.fetchOrders(); }
  },

  async onCancel(e) {
    try {
      const result = await api.cancelOrder(e.currentTarget.dataset.id);
      wx.showToast({ title: result.refundStatus === 'succeeded' ? '已取消并退款' : '已取消' });
      this.fetchOrders();
    } catch (err) { wx.showToast({ title: err.message || '取消失败', icon: 'none' }); }
  },

  onReorder(e) {
    const o = this.data.list[e.currentTarget.dataset.idx];
    if (!o) return;
    const app = getApp();
    if (app.globalData.user?.certStatus !== 'approved') {
      wx.showModal({
        title: '需先完成实名认证',
        content: '未通过实名认证暂不能下单，请前往「我的」查看认证状态。',
        confirmText: '去我的',
        success: (r) => { if (r.confirm) wx.switchTab({ url: '/pages/mine/mine' }); },
      });
      return;
    }
    wx.navigateTo({
      url: `/pages/order-create/order-create?svc=${o.serviceType}&fromPort=${o.fromPort}&toPort=${o.toPort}&acreage=${o.acreage || 12}&weightKg=${o.weightKg}&crop=${encodeURIComponent(o.crop || '')}`,
    });
  },
});
