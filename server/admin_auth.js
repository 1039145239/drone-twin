const { randomBytes, randomUUID, scryptSync, timingSafeEqual } = require('node:crypto');
const { transaction } = require('./db');
const { writeAuditLog } = require('./d_service');
const { AppError } = require('./lib/errors');
const { logger } = require('./lib/logger');
const { readSession, evictSessionCache, normalizeSessionToken } = require('./lib/session_cache');
const { accountSessionTokens, revokeAccountSessions, logoutSession } = require('./lib/session_mutations');

const log = logger.child({ module: 'admin-auth' });

const ADMIN_COOKIE_NAME = 'dt_admin_sid';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const ALL_PERMS = ['A', 'B', 'C', 'D'];

const SEED_ADMIN_ACCOUNTS = [
  {
    id: 'ADM-SUPER-01',
    username: 'admin',
    displayName: '系统超管',
    password: 'admin123',
    permissions: ['A', 'B', 'C', 'D'],
    isSuper: true,
    roleDesc: '全模块 + 倍速 + 实时数据 + 权限分配',
  },
  {
    id: 'ADM-ROLE-A',
    username: 'role_a',
    displayName: 'A岗数据分析师',
    password: 'demo123',
    permissions: ['A'],
    isSuper: false,
    roleDesc: '仅 A 岗经营分析、设备准入与健康监管',
  },
  {
    id: 'ADM-ROLE-B',
    username: 'role_b',
    displayName: 'B岗装备飞手',
    password: 'demo123',
    permissions: ['B'],
    isSuper: false,
    roleDesc: '仅 B 岗安检接单、摇杆操控与维保查看',
  },
  {
    id: 'ADM-ROLE-C',
    username: 'role_c',
    displayName: 'C岗调度专员',
    password: 'demo123',
    permissions: ['C'],
    isSuper: false,
    roleDesc: '仅 C 岗智能撮合、派单与气象熔断调度',
  },
  {
    id: 'ADM-ROLE-D',
    username: 'role_d',
    displayName: 'D岗运营监管',
    password: 'demo123',
    permissions: ['D'],
    isSuper: false,
    roleDesc: '仅 D 岗总控对账、实名审核与空域禁飞区手绘',
  },
];

function httpError(message, statusCode = 400, extra = {}) {
  return new AppError(message, statusCode, extra);
}

function demoAdminEnabled() {
  return process.env.NODE_ENV !== 'production' && process.env.SEED_ADMIN_ACCOUNTS !== 'false';
}

const demoAdminIds = SEED_ADMIN_ACCOUNTS.map((account) => account.id);

function hashPassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 6) throw httpError('密码长度至少需要 6 位', 400);
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pwd, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  if (!salt || !hex) return false;
  const actual = scryptSync(String(password || ''), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function normalizePermissions(rawPerms, isSuper = false) {
  if (isSuper) return [...ALL_PERMS];
  const arr = Array.isArray(rawPerms) ? rawPerms : [];
  const filtered = [];
  for (const p of ALL_PERMS) {
    if (arr.includes(p) && !filtered.includes(p)) filtered.push(p);
  }
  return filtered;
}

function parseCookies(req) {
  const out = {};
  const header = String(req?.headers?.cookie || '');
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function extractAdminToken(req) {
  const auth = String(req?.headers?.authorization || '');
  if (auth.startsWith('Bearer ')) {
    const tok = auth.slice(7).trim();
    if (tok) return tok;
  }
  const cookies = parseCookies(req);
  return cookies[ADMIN_COOKIE_NAME] || null;
}

function cookieHeader(token, maxAgeSec, req) {
  const val = token ? encodeURIComponent(token) : '';
  const proxyHttps = process.env.TRUST_PROXY === 'true'
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req?.socket?.remoteAddress)
    && req.headers?.['x-forwarded-proto'] === 'https';
  const secure = process.env.COOKIE_SECURE === 'true' || req?.socket?.encrypted || proxyHttps;
  return `${ADMIN_COOKIE_NAME}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

function formatAdminUser(row) {
  if (!row) return null;
  let perms = row.permissions;
  if (typeof perms === 'string') {
    try {
      perms = JSON.parse(perms);
    } catch {
      perms = [];
    }
  }
  const isSuper = Boolean(row.is_super);
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    permissions: normalizePermissions(perms, isSuper),
    isSuper,
    status: row.status || 'active',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function ensureAdminAuthTables(query) {
  await query(`CREATE TABLE IF NOT EXISTS admin_user (
    id VARCHAR(48) PRIMARY KEY,
    username VARCHAR(32) NOT NULL UNIQUE,
    display_name VARCHAR(32) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    permissions JSON NOT NULL,
    is_super TINYINT(1) NOT NULL DEFAULT 0,
    status ENUM('active','disabled') NOT NULL DEFAULT 'active',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await query(`CREATE TABLE IF NOT EXISTS admin_session (
    token VARCHAR(96) PRIMARY KEY,
    user_id VARCHAR(48) NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_admin_sess_uid (user_id),
    INDEX idx_admin_sess_exp (expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  if (!demoAdminEnabled()) {
    if (process.env.NODE_ENV === 'production' || process.env.BOOTSTRAP_ADMIN_USERNAME || process.env.BOOTSTRAP_ADMIN_PASSWORD) {
      const admins = await query("SELECT id FROM admin_user WHERE is_super=1 AND status='active'");
      if (!admins.some((admin) => !demoAdminIds.includes(admin.id))) {
        const username = process.env.BOOTSTRAP_ADMIN_USERNAME || '';
        const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';
        if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username) || password.length < 16
          || SEED_ADMIN_ACCOUNTS.some((account) => account.username.toLowerCase() === username.toLowerCase())) {
          throw Object.assign(new Error('A non-demo administrator is required'), { code: 'ADMIN_BOOTSTRAP_REQUIRED' });
        }
        await createAdminUser(query, { username, password, displayName: '系统管理员', isSuper: true });
        log.info('initial administrator created');
      }
    }
    return;
  }
  for (const seed of SEED_ADMIN_ACCOUNTS) {
    const [existing] = await query('SELECT id FROM admin_user WHERE username=?', [seed.username]);
    if (existing) continue;
    await query(
      `INSERT INTO admin_user (id, username, display_name, password_hash, permissions, is_super, status)
       VALUES (?, ?, ?, ?, ?, ?, 'active')`,
      [
        seed.id,
        seed.username,
        seed.displayName,
        hashPassword(seed.password),
        JSON.stringify(seed.permissions),
        seed.isSuper ? 1 : 0,
      ]
    );
  }
}

async function resolveAdminSession(query, req) {
  const token = extractAdminToken(req);
  if (!token) return null;
  const session = await readSession('admin', token, async () => {
    const [row] = await query(
      `SELECT s.token, s.expires_at, u.id, u.username, u.display_name, u.permissions,
              u.is_super, u.status, u.created_at, u.updated_at
       FROM admin_session s JOIN admin_user u ON u.id=s.user_id
       WHERE s.token=? AND s.expires_at>? AND u.status='active'`,
      [token, Date.now()]
    );
    const remainingMs = Number(row?.expires_at) - Date.now();
    if (!row || !(remainingMs > 0)) return null;
    return { token: normalizeSessionToken(row.token), user: formatAdminUser(row), remainingMs };
  });
  if (!session || !adminCanAuthenticate(session.user)) return null;
  req.userId = session.user.id;
  return { token: session.token, user: session.user };
}

function adminCanAuthenticate(user) {
  return user.status === 'active' && (demoAdminEnabled() || !demoAdminIds.includes(user.id));
}

async function liveAdminSessionTokens(query, tokens) {
  const rows = await query(
    `SELECT s.token, u.id, u.status FROM admin_session s JOIN admin_user u ON u.id=s.user_id
     WHERE s.token IN (${tokens.map(() => '?').join(',')}) AND s.expires_at>? AND u.status='active'`,
    [...tokens, Date.now()]
  );
  return new Set(rows.filter(adminCanAuthenticate).map((row) => normalizeSessionToken(row.token)));
}

async function requireAdminAuth(query, req, requiredPerms = null) {
  const session = await resolveAdminSession(query, req);
  if (!session) {
    throw httpError('请先登录后台管理系统', 401, { code: 'UNAUTHORIZED' });
  }
  const { user } = session;
  if (requiredPerms === 'SUPER') {
    if (!user.isSuper) {
      throw httpError('无权访问：仅超级管理员可执行此操作', 403, { code: 'FORBIDDEN' });
    }
    return session;
  }
  if (Array.isArray(requiredPerms) && requiredPerms.length > 0 && !user.isSuper) {
    const ok = requiredPerms.some((p) => user.permissions.includes(p));
    if (!ok) {
      throw httpError(`无权访问：需要 ${requiredPerms.join(' / ')} 岗模块权限`, 403, { code: 'FORBIDDEN' });
    }
  }
  return session;
}

async function loginAdminUser(query, body, res, limitAccount = (_id, authenticate) => authenticate(), runTransaction = transaction) {
  const username = String(body?.username || '').trim();
  const password = String(body?.password || '');
  if (!username || !password) throw httpError('请输入账号与密码', 400);

  const [row] = await query('SELECT * FROM admin_user WHERE username=?', [username]);
  await limitAccount(row?.id, () => {
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw httpError('账号或密码错误', 401);
    }
    if (!adminCanAuthenticate(row)) {
      throw httpError('该后台账号已被禁用，请联系超级管理员', 403);
    }
  });

  const token = randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await query('DELETE FROM admin_session WHERE expires_at <= ?', [Date.now()])
    .catch((err) => log.warn({ err, requestId: res?.req?.requestId }, 'expired session cleanup failed'));
  const current = await runTransaction(async (tx) => {
    const [locked] = await tx('SELECT * FROM admin_user WHERE id=? FOR UPDATE', [row.id]);
    if (!locked || locked.password_hash !== row.password_hash) throw httpError('账号或密码错误', 401);
    if (!adminCanAuthenticate(locked)) throw httpError('该后台账号已被禁用，请联系超级管理员', 403);
    await tx('INSERT INTO admin_session (token, user_id, expires_at) VALUES (?, ?, ?)', [token, locked.id, expiresAt]);
    return locked;
  });

  if (res) {
    if (res.req) res.req.userId = row.id;
    res.setHeader('Set-Cookie', cookieHeader(token, Math.floor(SESSION_TTL_MS / 1000), res.req));
  }
  return {
    ok: true,
    token,
    user: formatAdminUser(current),
  };
}

async function logoutAdminUser(_query, req, res) {
  const token = extractAdminToken(req);
  if (token) {
    const userId = await logoutSession('admin', token);
    if (userId) req.userId = userId;
  }
  if (res) {
    res.setHeader('Set-Cookie', cookieHeader('', 0, req));
  }
  return { ok: true };
}

function getDemoAdminAccounts() {
  if (!demoAdminEnabled()) return [];
  return SEED_ADMIN_ACCOUNTS.map((s) => ({
    username: s.username,
    displayName: s.displayName,
    permissions: [...s.permissions],
    isSuper: s.isSuper,
    hintPassword: s.password,
    roleDesc: s.roleDesc,
  }));
}

async function changeOwnAdminPassword(_query, actorUser, body, res) {
  const oldPassword = String(body?.oldPassword || '');
  const newPassword = String(body?.newPassword || '');
  if (!oldPassword || !newPassword) throw httpError('请填写原密码与新密码', 400);
  if (newPassword.length < 6) throw httpError('新密码长度至少 6 位', 400);

  const tokens = await transaction(async (tx) => {
    const [row] = await tx('SELECT * FROM admin_user WHERE id=? FOR UPDATE', [actorUser.id]);
    if (!row || !adminCanAuthenticate(row) || !verifyPassword(oldPassword, row.password_hash)) {
      throw httpError('原密码不正确', 400);
    }
    await tx('UPDATE admin_user SET password_hash=? WHERE id=?', [hashPassword(newPassword), row.id]);
    return revokeAccountSessions(tx, 'admin', row.id);
  });
  await evictSessionCache('admin', tokens);
  res?.setHeader('Set-Cookie', cookieHeader('', 0, res.req));
  return { ok: true, message: '密码已修改' };
}

async function listAdminUsers(query) {
  const rows = await query('SELECT id, username, display_name, permissions, is_super, status, created_at, updated_at FROM admin_user ORDER BY is_super DESC, created_at ASC, username ASC');
  return {
    users: rows.map(formatAdminUser),
    permissionDefs: ALL_PERMS,
  };
}

async function countActiveSuperAdmins(query, excludeUserId = null) {
  const rows = await query("SELECT id FROM admin_user WHERE is_super=1 AND status='active'");
  return rows.filter((r) => r.id !== excludeUserId).length;
}

async function createAdminUser(query, body) {
  const username = String(body?.username || '').trim();
  const displayName = String(body?.displayName || '').trim().slice(0, 32);
  const password = String(body?.password || '');
  const isSuper = Boolean(body?.isSuper);
  const permissions = normalizePermissions(body?.permissions, isSuper);

  if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) {
    throw httpError('登录账号需为 3~24 位字母、数字、下划线或短横线', 400);
  }
  if (!displayName) throw httpError('请填写账号显示名称', 400);
  if (!isSuper && permissions.length === 0) {
    throw httpError('非超级管理员至少需要勾选 1 个业务模块权限', 400);
  }

  const [dup] = await query('SELECT id FROM admin_user WHERE username=?', [username]);
  if (dup) throw httpError(`登录账号 ${username} 已存在`, 409);

  const id = 'ADM-' + randomUUID().slice(0, 8).toUpperCase();
  await query(
    `INSERT INTO admin_user (id, username, display_name, password_hash, permissions, is_super, status)
     VALUES (?, ?, ?, ?, ?, ?, 'active')`,
    [id, username, displayName, hashPassword(password), JSON.stringify(permissions), isSuper ? 1 : 0]
  );

  await writeAuditLog({
    query,
    actor: '超级管理员',
    actionType: 'admin_user_create',
    targetId: username,
    summary: `新增后台账号 ${username}（${isSuper ? '超级管理员' : permissions.join('/')}）`,
  });

  const [created] = await query('SELECT * FROM admin_user WHERE id=?', [id]);
  return { ok: true, user: formatAdminUser(created) };
}

async function updateAdminUser(query, actorUser, body) {
  const id = String(body?.id || '').trim();
  if (!id) throw httpError('缺少账号 ID', 400);
  const { target, updated, tokens, invalidate } = await transaction((tx) => applyAdminUserUpdate(tx, actorUser, id, body));
  if (invalidate) await evictSessionCache('admin', tokens);
  await writeAuditLog({
    query,
    actor: '超级管理员',
    actionType: 'admin_user_update',
    targetId: target.username,
    summary: `调整账号 ${target.username} 权限为 ${updated.isSuper ? '超级管理员' : updated.permissions.join('/')}（${updated.status === 'active' ? '启用' : '禁用'}）`,
  });
  return { ok: true, user: updated };
}

async function applyAdminUserUpdate(query, actorUser, id, body) {
  const [target] = await query('SELECT * FROM admin_user WHERE id=? FOR UPDATE', [id]);
  if (!target) throw httpError('目标账号不存在', 404);

  const nextDisplayName = body?.displayName !== undefined
    ? String(body.displayName || '').trim().slice(0, 32)
    : target.display_name;
  if (!nextDisplayName) throw httpError('显示名称不能为空', 400);

  const nextSuper = body?.isSuper !== undefined ? Boolean(body.isSuper) : Boolean(target.is_super);
  const nextStatus = body?.status !== undefined
    ? (body.status === 'disabled' ? 'disabled' : 'active')
    : target.status;

  if (target.id === actorUser.id && nextStatus === 'disabled') {
    throw httpError('不能禁用当前正在使用的超级管理员账号', 400);
  }
  if (target.id === actorUser.id && !nextSuper) {
    throw httpError('不能取消当前登录账号自身的超级管理员权限', 400);
  }

  if (Boolean(target.is_super) && (!nextSuper || nextStatus !== 'active')) {
    const others = await countActiveSuperAdmins(query, target.id);
    if (others < 1) {
      throw httpError('系统至少必须保留 1 名启用中的超级管理员', 400);
    }
  }

  const nextPerms = body?.permissions !== undefined || nextSuper
    ? normalizePermissions(body?.permissions ?? formatAdminUser(target).permissions, nextSuper)
    : formatAdminUser(target).permissions;

  if (!nextSuper && nextPerms.length === 0) {
    throw httpError('非超级管理员至少需保留 1 个业务模块权限', 400);
  }

  await query(
    'UPDATE admin_user SET display_name=?, permissions=?, is_super=?, status=? WHERE id=?',
    [nextDisplayName, JSON.stringify(nextPerms), nextSuper ? 1 : 0, nextStatus, id]
  );

  const previous = formatAdminUser(target);
  const revoke = nextStatus !== previous.status || nextSuper !== previous.isSuper
    || nextPerms.join(',') !== previous.permissions.join(',');
  let tokens = [];
  if (revoke) {
    tokens = await revokeAccountSessions(query, 'admin', target.id);
  } else if (nextDisplayName !== previous.displayName) {
    tokens = await accountSessionTokens(query, 'admin', target.id);
  }
  const [updated] = await query('SELECT * FROM admin_user WHERE id=?', [id]);
  return { target, updated: formatAdminUser(updated), tokens, invalidate: revoke || tokens.length > 0 };
}

async function resetAdminUserPassword(query, body) {
  const id = String(body?.id || '').trim();
  const newPassword = String(body?.newPassword || '');
  if (!id) throw httpError('缺少账号 ID', 400);
  const { username, tokens } = await transaction(async (tx) => {
    const [target] = await tx('SELECT id, username FROM admin_user WHERE id=? FOR UPDATE', [id]);
    if (!target) throw httpError('目标账号不存在', 404);
    await tx('UPDATE admin_user SET password_hash=? WHERE id=?', [hashPassword(newPassword), id]);
    return { username: target.username, tokens: await revokeAccountSessions(tx, 'admin', target.id) };
  });
  await evictSessionCache('admin', tokens);

  await writeAuditLog({
    query,
    actor: '超级管理员',
    actionType: 'admin_user_reset_pwd',
    targetId: username,
    summary: `重置后台账号 ${username} 登录密码`,
  });

  return { ok: true, message: `已重置 ${username} 的密码并强制重新登录` };
}

module.exports = {
  ADMIN_COOKIE_NAME,
  ALL_PERMS,
  ensureAdminAuthTables,
  resolveAdminSession,
  liveAdminSessionTokens,
  requireAdminAuth,
  loginAdminUser,
  logoutAdminUser,
  getDemoAdminAccounts,
  changeOwnAdminPassword,
  listAdminUsers,
  createAdminUser,
  updateAdminUser,
  resetAdminUserPassword,
};
