const { requireAdminAuth } = require('../admin_auth');

const GET_ADMIN_PERMS = {
  '/api/config': [],
  '/api/overview': [],
  '/api/vertiports': [],
  '/api/cost': ['A', 'C', 'D'],
  '/api/villages': [],
  '/api/drones': [],
  '/api/orders': [],
  '/api/orders/score': ['C'],
  '/api/capacity': ['A', 'B', 'C', 'D'],
  '/api/events': [],
  '/api/settle/pending': ['D'],
  '/api/report': ['D', 'A'],
  '/api/replay': [],
  '/api/report/export': ['D'],
  '/api/d/d1-overview': ['D'],
  '/api/d/d2-workbench': ['D'],
  '/api/d/d3-reconcile': ['D'],
  '/api/d/export': ['D'],
  '/api/snapshot': [],
  '/api/admin/debug/snapshot': 'SUPER',
  '/api/zones': [],
  '/api/a/ledger': ['A'],
  '/api/a/analytics': ['A'],
  '/api/a/monitor': ['A'],
  '/api/a/model-costs': ['A', 'C', 'D'],
  '/api/b/maint-advice': ['B', 'A'],
  '/api/admin/farmers': ['A', 'D'],
  '/api/admin/users': 'SUPER',
};

const POST_ADMIN_PERMS = {
  '/api/admin/auth/change-password': [],
  '/api/admin/users/create': 'SUPER',
  '/api/admin/users/update': 'SUPER',
  '/api/admin/users/reset-password': 'SUPER',
  '/api/sim/speed': 'SUPER',
  '/api/cost/param': ['A'],
  '/api/cost/reset': ['A'],
  '/api/a/model-costs': ['A'],
  '/api/a/drone/create': ['A'],
  '/api/a/drone/save': ['A'],
  '/api/a/drone/judge': ['A'],
  '/api/b/confirm': ['B'],
  '/api/b/fleet-policy': ['B'],
  '/api/b/fleet-cmd': ['B'],
  '/api/drone/manual': ['B'],
  '/api/drone/cmd': ['B', 'C'],
  '/api/demo/fault': ['B', 'C'],
  '/api/orders/new': ['C'],
  '/api/orders/dispatch': ['C'],
  '/api/orders/confirm': ['C'],
  '/api/orders/confirm-mode': ['C'],
  '/api/orders/release': ['C'],
  '/api/orders/redispatch': ['C'],
  '/api/orders/cancel': ['C'],
  '/api/orders/split-demo': ['C'],
  '/api/conflict/resolve': ['C'],
  '/api/weather/meltdown': ['C'],
  '/api/demo/abort': ['C'],
  '/api/demo/conflict': ['C'],
  '/api/settle': ['D'],
  '/api/d/settle-batch': ['D'],
  '/api/zones/toggle': ['D'],
  '/api/zones/add': ['D'],
  '/api/zones/update': ['D'],
  '/api/zones/remove': ['D'],
  '/api/admin/farmer/judge': ['A', 'D'],
};

async function enforceAdminRoutePerm(query, req, permMap, path) {
  const permSpec = permMap[path];
  if (permSpec !== undefined) {
    return requireAdminAuth(query, req, permSpec);
  }
  return null;
}

module.exports = {
  GET_ADMIN_PERMS,
  POST_ADMIN_PERMS,
  enforceAdminRoutePerm,
  requireAdminAuth,
};
