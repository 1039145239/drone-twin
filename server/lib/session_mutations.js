const { transaction } = require('../db');
const { evictSessionCache } = require('./session_cache');

const TABLES = {
  admin: { users: 'admin_user', sessions: 'admin_session' },
  miniapp: { users: 'miniapp_user', sessions: 'miniapp_session' },
};

// Call while holding the owner row lock to serialize changes with session issuance.
async function accountSessionTokens(tx, scope, userId) {
  if (process.env.REDIS_ENABLED !== 'true') return [];
  const rows = await tx(`SELECT token FROM ${TABLES[scope].sessions} WHERE user_id=? FOR UPDATE`, [userId]);
  return rows.map(({ token }) => token);
}

async function revokeAccountSessions(tx, scope, userId) {
  const tokens = await accountSessionTokens(tx, scope, userId);
  await tx(`DELETE FROM ${TABLES[scope].sessions} WHERE user_id=?`, [userId]);
  return tokens;
}

async function logoutSession(scope, token) {
  const { users, sessions } = TABLES[scope];
  const ended = await transaction(async (tx) => {
    const [session] = await tx(`SELECT token, user_id FROM ${sessions} WHERE token=?`, [token]);
    if (!session) return null;
    await tx(`SELECT id FROM ${users} WHERE id=? FOR UPDATE`, [session.user_id]);
    const tokens = await accountSessionTokens(tx, scope, session.user_id);
    await tx(`DELETE FROM ${sessions} WHERE token=? AND user_id=?`, [session.token, session.user_id]);
    return { userId: session.user_id, tokens };
  });
  if (!ended) return null;
  await evictSessionCache(scope, ended.tokens);
  return ended.userId;
}

module.exports = { accountSessionTokens, revokeAccountSessions, logoutSession };
