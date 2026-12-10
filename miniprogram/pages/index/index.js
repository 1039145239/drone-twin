const api = require('../../utils/api');

Page({
  data: {
    location: '彭城坝低空农服示范区',
    availableDrones: 4,
    totalDrones: 4,
    etaMin: 8,
    weatherMeltdown: null,
    weather: { badge: '适飞 · 优', tempC: 19, wind: '东南风2级', rainProb: '5%', summary: '未来6小时无降水，适合无人机作业' },
    presets: [
      { id: 'c1', serviceType: 'spray', toPort: 'P05', plotName: '五谷台柑橘园', acreage: 15, crop: '柑橘果树', title: '五谷台柑橘园防虫精喷', sub: '打药 · 15亩 · 预计 ¥240' },
      { id: 'c2', serviceType: 'lift', fromPort: 'P06', toPort: 'P04', weightKg: 50, crop: '鲜果农产品', title: '圆觉寺果蔬吊运至彭城镇', sub: '吊运 · 50kg · 透明里程计价' },
      { id: 'c3', serviceType: 'spread', toPort: 'P07', plotName: '界牌村水田北片', acreage: 20, crop: '复合颗粒肥', title: '界牌村水田颗粒肥追施', sub: '撒肥 · 20亩 · 预计 ¥245' },
      { id: 'c4', serviceType: 'patrol', toPort: 'P08', plotName: '刘家庙村柑橘果园', acreage: 18, crop: '果园病虫害巡检', title: '刘家庙村果园病虫害巡田', sub: '巡田 · 18亩 · 预计 ¥110' },
      { id: 'c5', serviceType: 'downlink', fromPort: 'P04', toPort: 'P06', weightKg: 5, crop: '种子', title: '种子/急需药品回程顺路下行', sub: '普通包裹 5kg · 返程搭载 ¥19' },
    ],
  },

  onShow() {
    this.loadHome();
  },

  async loadHome() {
    try {
      const res = await api.getHome();
      this.setData({
        location: res.location,
        availableDrones: res.availableDrones,
        totalDrones: res.totalDrones,
        etaMin: res.etaMin,
        weather: res.weather,
        weatherMeltdown: res.weatherMeltdown || null,
      });
    } catch (e) {
      // 保持默认兜底展示
    }
  },

  async ensureVerified(cb) {
    const app = getApp();
    app.requireLogin(async () => {
      if (app.globalData.user?.certStatus !== 'approved') {
        try {
          const me = await api.getMe();
          app.setSession(app.globalData.token, me.user, me.plots || []);
        } catch (e) {}
      }
      const st = app.globalData.user?.certStatus;
      if (st !== 'approved') {
        const msg = st === 'pending'
          ? '您的实名认证正在 A/D 岗审核中，审核通过后方可下单。'
          : st === 'rejected'
          ? '您的实名认证未通过，请前往「我的」重新提交审核后再下单。'
          : '未进行实名认证不能下单，请先前往「我的」提交实名认证。';
        wx.showModal({
          title: '需先完成实名认证',
          content: msg,
          confirmText: '去认证',
          success: (r) => { if (r.confirm) wx.switchTab({ url: '/pages/mine/mine' }); },
        });
        return;
      }
      cb();
    });
  },

  goCreate(e) {
    const svc = e.currentTarget.dataset.svc || 'lift';
    this.ensureVerified(() => {
      wx.navigateTo({ url: `/pages/order-create/order-create?svc=${svc}` });
    });
  },

  goPreset(e) {
    const p = this.data.presets[e.currentTarget.dataset.idx];
    if (!p) return;
    this.ensureVerified(() => {
      const q = `svc=${p.serviceType}&fromPort=${p.fromPort || 'P04'}&toPort=${p.toPort || 'P05'}&acreage=${p.acreage || 12}&weightKg=${p.weightKg || 40}&plotName=${encodeURIComponent(p.plotName || '')}&crop=${encodeURIComponent(p.crop || '')}`;
      wx.navigateTo({ url: `/pages/order-create/order-create?${q}` });
    });
  },

  onWeatherTap() {
    wx.showModal({
      title: '彭城坝农飞气象窗口',
      content: `${this.data.weather.badge}｜${this.data.weather.summary}`,
      showCancel: false,
    });
  },

  onSwitchPilot() {
    wx.showModal({
      title: '切换到飞手端',
      content: '当前已上线农户端（下单 / 进度 / 挂账），飞手接单端将在下一阶段补充。',
      showCancel: false,
    });
  },
});
