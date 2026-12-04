const { query } = require('../db');
const { listAdminFarmers, judgeFarmerCert } = require('../miniapp_users');
const { withAuthAttemptLimit, withAdminAccountLimit } = require('../middleware/rate_limit');
const {
  resolveAdminSession,
  requireAdminAuth,
  loginAdminUser,
  logoutAdminUser,
  getDemoAdminAccounts,
  changeOwnAdminPassword,
  listAdminUsers,
  createAdminUser,
  updateAdminUser,
  resetAdminUserPassword,
} = require('../admin_auth');

const getRoutes = {
  '/api/admin/auth/demo-accounts': async () => ({ accounts: getDemoAdminAccounts() }),

  '/api/admin/auth/me': async (input, reply, req) => {
    const sess = await resolveAdminSession(query, req);
    return sess ? { authenticated: true, user: sess.user } : { authenticated: false, user: null };
  },

  '/api/admin/users': async () => listAdminUsers(query),

  '/api/admin/farmers': async () => listAdminFarmers(query),
};

const postRoutes = {
  '/api/admin/farmer/judge': async (body) => judgeFarmerCert(body || {}),
  '/api/admin/auth/login': async (body, req, res) =>
    withAuthAttemptLimit(req, res, 'admin-login', '', () =>
      loginAdminUser(query, body, res, (id, authenticate) => withAdminAccountLimit(res, id, authenticate))
    ),
  '/api/admin/auth/logout': async (body, req, res) => logoutAdminUser(query, req, res),
  '/api/admin/auth/change-password': async (body, req, res) => {
    const { user } = await requireAdminAuth(query, req);
    return changeOwnAdminPassword(query, user, body, res);
  },
  '/api/admin/users/create': async (body) => createAdminUser(query, body),
  '/api/admin/users/update': async (body, req) => {
    const { user } = await requireAdminAuth(query, req, 'SUPER');
    return updateAdminUser(query, user, body);
  },
  '/api/admin/users/reset-password': async (body) => resetAdminUserPassword(query, body),
};

module.exports = { getRoutes, postRoutes };
