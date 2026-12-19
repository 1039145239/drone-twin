function request(path, method = 'GET', data, opts = {}) {
  const app = getApp();
  const base = (app && app.globalData && app.globalData.apiBase) || 'http://127.0.0.1:5180/api';
  const header = { 'Content-Type': 'application/json' };
  const token = app && app.globalData && app.globalData.token;
  if (token) header.Authorization = 'Bearer ' + token;

  return new Promise((resolve, reject) => {
    wx.request({
      url: base + path,
      method,
      data,
      header,
      success(res) {
        if (res.statusCode === 401 && !opts.skipAuthReset && app && app.clearSession) {
          app.clearSession();
        }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data);
        else reject(Object.assign(new Error((res.data && res.data.error) || '请求失败'), { statusCode: res.statusCode }));
      },
      fail: reject,
    });
  });
}

module.exports = {
  pilotDevices: id => request('/pilot/my-devices?droneId=' + encodeURIComponent(id)),
  getHome: () => request('/miniapp/home', 'GET', undefined, { skipAuthReset: true }),
  getDemoAccounts: () => request('/miniapp/auth/demo-accounts', 'GET', undefined, { skipAuthReset: true }),
  sendCode: (body) => request('/miniapp/auth/send-code', 'POST', body, { skipAuthReset: true }),
  register: (body) => request('/miniapp/auth/register', 'POST', body, { skipAuthReset: true }),
  login: (body) => request('/miniapp/auth/login', 'POST', body, { skipAuthReset: true }),
  resetPassword: (body) => request('/miniapp/auth/reset-password', 'POST', body, { skipAuthReset: true }),
  logout: () => request('/miniapp/auth/logout', 'POST', {}, { skipAuthReset: true }),
  getMe: () => request('/miniapp/me'),
  getBills: () => request('/miniapp/bills'),
  getProfit: (period = '7d') => request('/miniapp/profit?period=' + encodeURIComponent(period)),
  updateProfile: (body) => request('/miniapp/profile', 'POST', body),
  applyCert: (body) => request('/miniapp/cert/apply', 'POST', body),
  savePlot: (body) => request('/miniapp/plots/save', 'POST', body),
  deletePlot: (body) => request('/miniapp/plots/delete', 'POST', body),

  getOrders: () => request('/miniapp/orders'),
  getTrack: (id) => request('/miniapp/order/track?id=' + encodeURIComponent(id)),
  createOrder: (body) => request('/miniapp/order', 'POST', body),
  payOrder: (orderId) => request('/miniapp/order/pay', 'POST', { orderId }),
  confirmPayment: (paymentId) => request('/miniapp/payment/confirm', 'POST', { paymentId }),
  cancelOrder: (orderId) => request('/miniapp/order/cancel', 'POST', { orderId }),
};
