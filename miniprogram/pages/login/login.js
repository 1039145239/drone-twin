const api = require('../../utils/api');

Page({
  data: {
    mode: 'password',
    phone: '',
    password: '',
    code: '',
    name: '',
    villageName: '彭城坝社区',
    demoCode: '',
    countdown: 0,
    submitting: false,
    demoAccounts: [],
  },

  onLoad() {
    this.loadDemoAccounts();
  },

  onUnload() {
    if (this._timer) clearInterval(this._timer);
  },

  async loadDemoAccounts() {
    try {
      const r = await api.getDemoAccounts();
      this.setData({ demoAccounts: r.accounts || [] });
    } catch (e) {}
  },

  onModeTap(e) {
    this.setData({ mode: e.currentTarget.dataset.mode, demoCode: '' });
  },

  onToggleReset() {
    this.setData({ mode: this.data.mode === 'reset' ? 'password' : 'reset', demoCode: '' });
  },

  onInput(e) {
    this.setData({ [e.currentTarget.dataset.k]: e.detail.value });
  },

  onFillDemo(e) {
    const acc = this.data.demoAccounts[e.currentTarget.dataset.idx];
    if (!acc) return;
    this.setData({
      mode: 'password',
      phone: acc.phone,
      password: acc.demoPassword || '123456',
    });
    wx.showToast({ title: `已填入 ${acc.name}`, icon: 'none' });
  },

  async onSendCode() {
    if (this.data.countdown > 0) return;
    try {
      const r = await api.sendCode({
        phone: this.data.phone.trim(),
        purpose: this.data.mode === 'reset' ? 'reset' : 'login',
      });
      this.setData({ demoCode: r.demoCode, code: r.demoCode, countdown: 60 });
      if (this._timer) clearInterval(this._timer);
      this._timer = setInterval(() => {
        const next = this.data.countdown - 1;
        if (next <= 0) {
          clearInterval(this._timer);
          this.setData({ countdown: 0 });
        } else {
          this.setData({ countdown: next });
        }
      }, 1000);
    } catch (e) {
      wx.showToast({ title: e.message || '发送失败', icon: 'none' });
    }
  },

  async onSubmit() {
    if (this.data.submitting) return;
    this.setData({ submitting: true });
    const { mode, phone, password, code, name, villageName } = this.data;
    try {
      if (mode === 'reset') {
        await api.resetPassword({ phone: phone.trim(), code: code.trim(), newPassword: password });
        wx.showToast({ title: '密码已重置，请登录', icon: 'none' });
        this.setData({ mode: 'password' });
        return;
      }

      const res = mode === 'register'
        ? await api.register({ phone: phone.trim(), password, name: name.trim(), villageName: villageName.trim() })
        : mode === 'code'
        ? await api.login({ mode: 'code', phone: phone.trim(), code: code.trim() })
        : await api.login({ mode: 'password', phone: phone.trim(), password });

      const app = getApp();
      app.setSession(res.token, res.user, res.plots || []);
      wx.showToast({ title: `欢迎，${res.user.name}` });

      const pending = app.globalData.pendingAction;
      app.globalData.pendingAction = null;
      setTimeout(() => {
        if (typeof pending === 'function') {
          wx.navigateBack({ delta: 1, complete: () => pending() });
        } else if (getCurrentPages().length > 1) {
          wx.navigateBack({ delta: 1 });
        } else {
          wx.switchTab({ url: '/pages/index/index' });
        }
      }, 350);
    } catch (e) {
      wx.showToast({ title: e.message || '操作失败', icon: 'none' });
    } finally {
      this.setData({ submitting: false });
    }
  },
});
