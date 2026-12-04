const { randomBytes, randomUUID, scryptSync, timingSafeEqual } = require('node:crypto');
const { transaction } = require('./db');
const { writeAuditLog } = require('./d_service');
const { AppError } = require('./lib/errors');
const { readSession, evictSessionCache, normalizeSessionToken } = require('./lib/session_cache');
const { accountSessionTokens, revokeAccountSessions, logoutSession } = require('./lib/session_mutations');
const { CODE_TTL_MS, issueVerificationCode, consumeVerificationCode } = require('./lib/verification_codes');
const { limitVerificationSend } = require('./middleware/rate_limit');
const { parseOrderExtra } = require('./order_fulfillment');

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_VILLAGE = '彭城坝社区';

const DEMO_USERS = [
  {
    id: 'U-DEMO-ZHANG',
    phone: '18000006521',
    name: '张大伯',
    villageName: '彭城坝社区',
    role: 'farmer',
    certStatus: 'approved',
    certRealName: '张建国',
    certIdMasked: '5113**********6521',
    certReviewedBy: 'A岗运营',
    tag: '已实名 · 可挂账',
    plots: [
      { id: 'PLOT-DEMO-1', name: '五谷台柑橘园 1 号坡', portId: 'P05', crop: '柑橘', acreage: 15 },
      { id: 'PLOT-DEMO-2', name: '蔬菜大棚连片区', portId: 'P03', crop: '蔬菜', acreage: 10 },
      { id: 'PLOT-DEMO-3', name: '界牌村水田北片', portId: 'P07', crop: '水稻', acreage: 20 },
    ],
  },
  {
    id: 'U-DEMO-LI',
    phone: '13800001122',
    name: '李大姐',
    villageName: '圆觉寺村',
    role: 'farmer',
    certStatus: 'unverified',
    certRealName: null,
    certIdMasked: null,
    certReviewedBy: null,
    tag: '未实名 · 演示申请审核',
    plots: [
      { id: 'PLOT-DEMO-4', name: '圆觉寺东坡果园', portId: 'P06', crop: '柑橘果树', acreage: 8 },
    ],
  },
  {
    id: 'U-DEMO-PILOT',
    phone: '13900006688',
    name: '王飞手',
    villageName: '彭城镇枢纽',
    role: 'both',
    certStatus: 'approved',
    certRealName: '王磊',
    certIdMasked: '5113**********6688',
    certReviewedBy: 'D岗运营',
    tag: '飞手/农户双栖',
    plots: [],
  },
];

function httpError(message, statusCode = 400) {
  return new AppError(message, statusCode);
}

const demoUserIds = DEMO_USERS.map((user) => user.id);

function demoMiniappEnabled() {
  return process.env.NODE_ENV !== 'production' && process.env.DEMO_MINIAPP_ENABLED !== 'false';
}

function requireDemoCode() {
  if (!demoMiniappEnabled()) {
    throw new AppError('当前环境未启用短信验证码', 403, { code: 'SMS_UNAVAILABLE' });
  }
}

function normalizePhone(raw) {
  const phone = String(raw || '').trim();
  if (!/^1\d{10}$/.test(phone)) throw httpError('请输入 11 位有效手机号', 400);
  return phone;
}

function maskPhone(phone) {
  const s = String(phone || '').trim();
  if (/^1\d{10}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
  return s || '—';
}

function maskIdCard(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s)) throw httpError('请输入 18 位有效身份证号', 400);
  const y = Number(s.slice(6, 10));
  const m = Number(s.slice(10, 12));
  const d = Number(s.slice(12, 14));
  const dt = new Date(y, m - 1, d);
  if (y < 1920 || y > 2012 || m < 1 || m > 12 || d < 1 || d > 31 || dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    throw httpError('身份证号出生日期无效，请核对后重填', 400);
  }
  return s.slice(0, 4) + '**********' + s.slice(14);
}

function hashPassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 6 || pwd.length > 64) throw httpError('密码长度需在 6 到 64 位之间', 400);
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(pwd, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actualBuf = scryptSync(String(password || ''), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function userDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    phone: row.phone,
    maskedPhone: maskPhone(row.phone),
    name: row.name,
    villageName: row.village_name || DEFAULT_VILLAGE,
    role: row.role || 'farmer',
    certStatus: row.cert_status || 'unverified',
    certRealName: row.cert_real_name || null,
    certIdMasked: row.cert_id_masked || null,
    certRejectReason: row.cert_reject_reason || '',
    certSubmittedAt: row.cert_submitted_at || null,
    certReviewedBy: row.cert_reviewed_by || null,
    certReviewedAt: row.cert_reviewed_at || null,
    canCredit: row.cert_status === 'approved',
    createdAt: row.created_at || null,
  };
}

function plotDto(row) {
  return {
    id: row.id,
    name: row.name,
    port: row.port_id,
    portId: row.port_id,
    crop: row.crop,
    acreage: Number(row.acreage),
  };
}

async function ensureMiniappUserTables(query) {
  await query(`
    CREATE TABLE IF NOT EXISTS miniapp_user (
      id VARCHAR(36) PRIMARY KEY,
      phone VARCHAR(20) NOT NULL UNIQUE,
      password_hash VARCHAR(200) NOT NULL,
      name VARCHAR(32) NOT NULL,
      village_name VARCHAR(64) NOT NULL DEFAULT '彭城坝社区',
      role ENUM('farmer','pilot','both') NOT NULL DEFAULT 'farmer',
      cert_status ENUM('unverified','pending','approved','rejected') NOT NULL DEFAULT 'unverified',
      cert_real_name VARCHAR(32) NULL,
      cert_id_masked VARCHAR(32) NULL,
      cert_reject_reason VARCHAR(255) NULL,
      cert_submitted_at DATETIME(3) NULL,
      cert_reviewed_by VARCHAR(32) NULL,
      cert_reviewed_at DATETIME(3) NULL,
      wx_openid VARCHAR(64) NULL UNIQUE,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY idx_mu_cert (cert_status, cert_submitted_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS miniapp_session (
      token VARCHAR(80) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      created_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      KEY idx_ms_user (user_id),
      KEY idx_ms_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS farmer_plot (
      id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      name VARCHAR(64) NOT NULL,
      port_id VARCHAR(16) NOT NULL DEFAULT 'P05',
      crop VARCHAR(32) NOT NULL DEFAULT '柑橘',
      acreage DECIMAL(6,1) NOT NULL DEFAULT 10.0,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY idx_fp_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await query('ALTER TABLE miniapp_user MODIFY COLUMN password_hash VARCHAR(200) NOT NULL');

  if (!demoMiniappEnabled()) return;
  const now = new Date();
  for (const demo of DEMO_USERS) {
    const existing = await query('SELECT id FROM miniapp_user WHERE id=? OR phone=? LIMIT 1', [demo.id, demo.phone]);
    if (!existing.length) {
      await query(
        `INSERT INTO miniapp_user
         (id, phone, password_hash, name, village_name, role, cert_status, cert_real_name, cert_id_masked, cert_submitted_at, cert_reviewed_by, cert_reviewed_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          demo.id,
          demo.phone,
          hashPassword('123456'),
          demo.name,
          demo.villageName,
          demo.role,
          demo.certStatus,
          demo.certRealName,
          demo.certIdMasked,
          demo.certStatus === 'approved' ? now : null,
          demo.certReviewedBy,
          demo.certStatus === 'approved' ? now : null,
          now,
        ]
      );
      for (const pl of demo.plots) {
        await query(
          'INSERT IGNORE INTO farmer_plot (id, user_id, name, port_id, crop, acreage) VALUES (?,?,?,?,?,?)',
          [pl.id, demo.id, pl.name, pl.portId, pl.crop, pl.acreage]
        );
      }
    }
  }

  // 幂等兼容：将历史未绑定 userId 的小程序演示订单归属到默认演示账号张大伯
  await query(
    `UPDATE delivery_order
     SET extra = JSON_SET(
       COALESCE(extra, JSON_OBJECT()),
       '$.userId', ?,
       '$.farmerName', COALESCE(NULLIF(extra->>'$.farmerName', ''), ?),
       '$.farmerPhone', COALESCE(NULLIF(extra->>'$.farmerPhone', ''), ?)
     )
     WHERE extra->>'$.source' = 'miniapp'
       AND (extra->>'$.userId' IS NULL OR extra->>'$.userId' = '')`,
    ['U-DEMO-ZHANG', '张大伯', maskPhone('18000006521')]
  );
}

function extractBearerToken(req) {
  const auth = String(req?.headers?.authorization || '');
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]{16,120})$/i);
  return m ? m[1] : '';
}

async function resolveAuthUser(query, req) {
  const token = extractBearerToken(req);
  if (!token) return null;
  const session = await readSession('miniapp', token, async () => {
    const [row] = await query(
      `SELECT s.token, TIMESTAMPDIFF(MICROSECOND, NOW(3), s.expires_at) DIV 1000 AS remaining_ms,
              u.id, u.phone, u.name, u.village_name, u.role, u.cert_status, u.cert_real_name,
              u.cert_id_masked, u.cert_reject_reason, u.cert_submitted_at,
              u.cert_reviewed_by, u.cert_reviewed_at, u.created_at
       FROM miniapp_session s JOIN miniapp_user u ON u.id=s.user_id
       WHERE s.token=? AND s.expires_at>NOW(3)`,
      [token]
    );
    if (!row) return null;
    const { token: storedToken, remaining_ms, ...user } = row;
    return { user, token: normalizeSessionToken(storedToken), remainingMs: Number(remaining_ms) };
  });
  if (!session || !miniappCanAuthenticate(session.user.id)) return null;
  req.userId = session.user.id;
  return { user: session.user, token: session.token };
}

function miniappCanAuthenticate(userId) {
  return demoMiniappEnabled() || !demoUserIds.includes(userId);
}

async function liveMiniappSessionTokens(query, tokens) {
  const rows = await query(
    `SELECT s.token, u.id FROM miniapp_session s JOIN miniapp_user u ON u.id=s.user_id
     WHERE s.token IN (${tokens.map(() => '?').join(',')}) AND s.expires_at>NOW(3)`,
    tokens
  );
  return new Set(rows.filter((row) => miniappCanAuthenticate(row.id)).map((row) => normalizeSessionToken(row.token)));
}

async function requireAuthUser(query, req) {
  const resolved = await resolveAuthUser(query, req);
  if (!resolved) throw httpError('请先登录小程序账号', 401);
  return resolved;
}

async function createSession(userId, passwordHash) {
  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const user = await transaction(async (tx) => {
    const [locked] = await tx('SELECT * FROM miniapp_user WHERE id=? FOR UPDATE', [userId]);
    if (!locked || locked.password_hash !== passwordHash) throw httpError('登录信息已变更，请重新登录', 401);
    if (!miniappCanAuthenticate(locked.id)) throw httpError('该账号未启用', 403);
    await tx(
      'INSERT INTO miniapp_session (token, user_id, created_at, expires_at) VALUES (?,?,?,?)',
      [token, userId, now, expiresAt]
    );
    return locked;
  });
  return { token, expiresAt: expiresAt.toISOString(), user };
}

async function getDemoAccounts(query) {
  if (!demoMiniappEnabled()) return { accounts: [] };
  const ids = demoUserIds;
  const rows = await query(
    `SELECT id, phone, name, village_name, role, cert_status
     FROM miniapp_user
     WHERE id IN (${ids.map(() => '?').join(',')})
     ORDER BY FIELD(id, ${ids.map(() => '?').join(',')})`,
    [...ids, ...ids]
  );
  const tagMap = new Map(DEMO_USERS.map((u) => [u.id, u.tag]));
  return {
    accounts: rows.map((r) => ({
      id: r.id,
      phone: r.phone,
      maskedPhone: maskPhone(r.phone),
      name: r.name,
      villageName: r.village_name,
      role: r.role,
      certStatus: r.cert_status,
      demoPassword: '123456',
      tag: tagMap.get(r.id) || (r.cert_status === 'approved' ? '已实名' : '未实名'),
    })),
  };
}

function sendVerificationCode(body = {}, req, res) {
  requireDemoCode();
  const phone = normalizePhone(body.phone);
  const purpose = body.purpose === 'reset' ? 'reset' : 'login';
  return limitVerificationSend(req, res, phone).then(async () => {
    const code = await issueVerificationCode(phone, purpose);
    return {
      ok: true,
      phone: maskPhone(phone),
      purpose,
      expiresInSec: CODE_TTL_MS / 1000,
      demoCode: code,
    };
  });
}

async function registerUser(query, body = {}) {
  const phone = normalizePhone(body.phone);
  const passwordHash = hashPassword(body.password);
  const name = String(body.name || '').trim().slice(0, 32);
  if (!name) throw httpError('请填写姓名或称呼', 400);
  const villageName = String(body.villageName || DEFAULT_VILLAGE).trim().slice(0, 64) || DEFAULT_VILLAGE;

  const dup = await query('SELECT id FROM miniapp_user WHERE phone=? LIMIT 1', [phone]);
  if (dup.length) throw httpError('该手机号已注册，请直接登录', 409);

  const id = 'U-' + randomUUID().slice(0, 12).toUpperCase();
  const now = new Date();
  await query(
    `INSERT INTO miniapp_user (id, phone, password_hash, name, village_name, role, cert_status, created_at)
     VALUES (?,?,?,?,?,'farmer','unverified',?)`,
    [id, phone, passwordHash, name, villageName, now]
  );

  await writeAuditLog({
    query,
    actor: name,
    actionType: 'miniapp_register',
    targetId: id,
    summary: `小程序新用户注册：${name} (${maskPhone(phone)})`,
  });

  const { user, ...session } = await createSession(id, passwordHash);
  return { ok: true, ...session, user: userDto(user), plots: [] };
}

async function loginUser(query, body = {}) {
  const phone = normalizePhone(body.phone);
  const mode = body.mode === 'code' ? 'code' : 'password';
  const rows = await query('SELECT * FROM miniapp_user WHERE phone=? LIMIT 1', [phone]);
  const userRow = rows[0];
  if (!userRow) throw httpError('该手机号尚未注册', 404);
  if (!miniappCanAuthenticate(userRow.id)) throw httpError('该账号未启用', 403);

  if (mode === 'code') {
    requireDemoCode();
    await consumeVerificationCode(phone, 'login', body.code);
  } else {
    if (!verifyPassword(body.password, userRow.password_hash)) {
      throw httpError('手机号或密码错误', 401);
    }
  }

  const { user, ...session } = await createSession(userRow.id, userRow.password_hash);
  const plots = await query('SELECT * FROM farmer_plot WHERE user_id=? ORDER BY created_at ASC', [userRow.id]);
  return {
    ok: true,
    ...session,
    user: userDto(user),
    plots: plots.map(plotDto),
  };
}

async function resetPassword(_query, body = {}) {
  const phone = normalizePhone(body.phone);
  requireDemoCode();
  await consumeVerificationCode(phone, 'reset', body.code);
  const newHash = hashPassword(body.newPassword ?? body.password);

  const tokens = await transaction(async (tx) => {
    const [user] = await tx('SELECT id FROM miniapp_user WHERE phone=? FOR UPDATE', [phone]);
    if (!user) throw httpError('该手机号尚未注册', 404);
    await tx('UPDATE miniapp_user SET password_hash=? WHERE id=?', [newHash, user.id]);
    return revokeAccountSessions(tx, 'miniapp', user.id);
  });
  await evictSessionCache('miniapp', tokens);
  return { ok: true, message: '密码已重置，请使用新密码登录' };
}

async function logoutUser(_query, req) {
  const token = extractBearerToken(req);
  if (token) {
    const userId = await logoutSession('miniapp', token);
    if (userId) req.userId = userId;
  }
  return { ok: true };
}

async function getMe(query, userRow) {
  const plots = await query('SELECT * FROM farmer_plot WHERE user_id=? ORDER BY created_at ASC', [userRow.id]);
  return {
    ok: true,
    user: userDto(userRow),
    plots: plots.map(plotDto),
  };
}

async function updateProfile(query, userRow, body = {}) {
  const name = String(body.name || '').trim().slice(0, 32);
  if (!name) throw httpError('姓名不能为空', 400);
  const villageName = String(body.villageName || DEFAULT_VILLAGE).trim().slice(0, 64) || DEFAULT_VILLAGE;
  await query('UPDATE miniapp_user SET name=?, village_name=? WHERE id=?', [name, villageName, userRow.id]);
  const [fresh] = await query('SELECT * FROM miniapp_user WHERE id=?', [userRow.id]);
  return { ok: true, user: userDto(fresh) };
}

async function applyCertification(query, userRow, body = {}) {
  if (userRow.cert_status === 'approved') {
    throw httpError('您的账号已通过实名认证，无需重复申请', 409);
  }
  const realName = String(body.realName || '').trim().slice(0, 32);
  if (!/^[\u4e00-\u9fa5A-Za-z·]{2,32}$/.test(realName)) {
    throw httpError('请填写真实姓名（至少 2 个汉字或字母）', 400);
  }
  const maskedId = maskIdCard(body.idCard);
  const villageName = String(body.villageName || '').trim().slice(0, 64);
  if (!villageName) throw httpError('请填写所属村社或示范区', 400);
  const now = new Date();

  const updated = await query(
    `UPDATE miniapp_user
     SET name=?, village_name=?, cert_status='pending', cert_real_name=?, cert_id_masked=?,
         cert_reject_reason='', cert_submitted_at=?, cert_reviewed_by=NULL, cert_reviewed_at=NULL
     WHERE id=? AND cert_status<>'approved'`,
    [realName, villageName, realName, maskedId, now, userRow.id]
  );
  if (!updated.affectedRows) throw httpError('您的账号已通过实名认证，无需重复申请', 409);

  await writeAuditLog({
    query,
    actor: realName,
    actionType: 'farmer_cert_apply',
    targetId: userRow.id,
    summary: `农户提交实名与挂账准入申请：${realName} (${maskPhone(userRow.phone)})`,
    meta: { userId: userRow.id, villageName, certIdMasked: maskedId },
  });

  const [fresh] = await query('SELECT * FROM miniapp_user WHERE id=?', [userRow.id]);
  return { ok: true, user: userDto(fresh) };
}

async function savePlot(query, userRow, body = {}) {
  const name = String(body.name || '').trim().slice(0, 64);
  if (!name) throw httpError('请填写地块名称', 400);
  const portId = String(body.portId || body.port || 'P05').trim().slice(0, 16) || 'P05';
  const crop = String(body.crop || '柑橘').trim().slice(0, 32) || '柑橘';
  const acreage = Math.max(0.5, Math.min(500, Number(body.acreage || 10)));
  if (!Number.isFinite(acreage)) throw httpError('地块面积无效', 400);

  const editId = String(body.id || '').trim();
  if (editId) {
    const owned = await query('SELECT id FROM farmer_plot WHERE id=? AND user_id=? LIMIT 1', [editId, userRow.id]);
    if (!owned.length) throw httpError('地块不存在或无权编辑', 404);
    await query(
      'UPDATE farmer_plot SET name=?, port_id=?, crop=?, acreage=? WHERE id=? AND user_id=?',
      [name, portId, crop, acreage.toFixed(1), editId, userRow.id]
    );
  } else {
    const id = 'PLOT-' + randomUUID().slice(0, 10).toUpperCase();
    await query(
      'INSERT INTO farmer_plot (id, user_id, name, port_id, crop, acreage) VALUES (?,?,?,?,?,?)',
      [id, userRow.id, name, portId, crop, acreage.toFixed(1)]
    );
  }

  const plots = await query('SELECT * FROM farmer_plot WHERE user_id=? ORDER BY created_at ASC', [userRow.id]);
  return { ok: true, plots: plots.map(plotDto) };
}

async function deletePlot(query, userRow, body = {}) {
  const plotId = String(body.id || '').trim();
  if (!plotId) throw httpError('缺少地块 ID', 400);
  const r = await query('DELETE FROM farmer_plot WHERE id=? AND user_id=?', [plotId, userRow.id]);
  if (!r.affectedRows) throw httpError('地块不存在或无权删除', 404);
  const plots = await query('SELECT * FROM farmer_plot WHERE user_id=? ORDER BY created_at ASC', [userRow.id]);
  return { ok: true, plots: plots.map(plotDto) };
}

async function listAdminFarmers(query) {
  const rows = await query(`
    SELECT id, phone, name, village_name, role, cert_status, cert_real_name, cert_id_masked,
           cert_reject_reason, cert_submitted_at, cert_reviewed_by, cert_reviewed_at, created_at
    FROM miniapp_user
    ORDER BY FIELD(cert_status, 'pending', 'rejected', 'unverified', 'approved'),
             COALESCE(cert_submitted_at, created_at) DESC
  `);
  const farmers = rows.map(userDto);
  return {
    ok: true,
    farmers,
    counts: {
      total: farmers.length,
      pending: farmers.filter((f) => f.certStatus === 'pending').length,
      approved: farmers.filter((f) => f.certStatus === 'approved').length,
      rejected: farmers.filter((f) => f.certStatus === 'rejected').length,
      unverified: farmers.filter((f) => f.certStatus === 'unverified').length,
    },
  };
}

async function judgeFarmerCert({ userId, decision, reason, actorRole }) {
  const uid = String(userId || '').trim();
  if (!uid) throw httpError('缺少 userId', 400);
  if (!['approved', 'rejected'].includes(decision)) throw httpError('审核结果无效', 400);
  const rejectReason = decision === 'rejected'
    ? (String(reason || '').trim().slice(0, 255) || '实名信息或所属村社核验未通过')
    : '';
  const actor = actorRole === 'D' ? 'D岗运营' : 'A岗运营';
  const now = new Date();

  const { farmer, tokens } = await transaction(async (tx) => {
    const [row] = await tx('SELECT * FROM miniapp_user WHERE id=? FOR UPDATE', [uid]);
    if (!row) throw httpError('用户不存在', 404);
    if (!row.cert_real_name || !row.cert_id_masked || row.cert_status === 'unverified') {
      throw httpError('该农户尚未提交实名认证资料（真实姓名与身份证号），不可审核操作', 400);
    }
    if (row.cert_status === decision) {
      throw httpError(decision === 'approved' ? '该农户已通过实名审核，无需重复通过' : '该农户当前已处于驳回状态', 409);
    }
    await tx(
      `UPDATE miniapp_user
       SET cert_status=?, cert_reject_reason=?, cert_reviewed_by=?, cert_reviewed_at=?
       WHERE id=?`,
      [decision, rejectReason, actor, now, uid]
    );
    await writeAuditLog({
      query: tx,
      required: true,
      actor,
      actionType: 'farmer_cert_judge',
      targetId: uid,
      summary: `审核农户实名与挂账资格 ${row.cert_real_name || row.name}：${decision === 'approved' ? '通过（允许挂账）' : '驳回（' + rejectReason + '）'}`,
      meta: { userId: uid, decision, rejectReason, phone: maskPhone(row.phone) },
    });
    const [fresh] = await tx('SELECT * FROM miniapp_user WHERE id=?', [uid]);
    return { farmer: userDto(fresh), tokens: await accountSessionTokens(tx, 'miniapp', uid) };
  });
  await evictSessionCache('miniapp', tokens);
  return { ok: true, farmer };
}

async function assertOrderOwner(query, orderId, userRow) {
  const rows = await query('SELECT id, extra FROM delivery_order WHERE id=? LIMIT 1', [orderId]);
  const r = rows[0];
  if (!r) throw httpError('订单不存在', 404);
  const extra = parseOrderExtra(r.extra);
  if (extra.source !== 'miniapp') throw httpError('无权操作非小程序订单', 403);
  if (!extra.userId || extra.userId !== userRow.id) {
    throw httpError('无权查看或操作其他用户的订单', 403);
  }
  return extra;
}

async function assertPaymentOwner(query, paymentId, userRow) {
  const [pay] = await query('SELECT order_id FROM miniapp_payment WHERE id=? LIMIT 1', [paymentId]);
  if (!pay) throw httpError('支付单不存在', 404);
  return assertOrderOwner(query, pay.order_id, userRow);
}

module.exports = {
  ensureMiniappUserTables,
  resolveAuthUser,
  liveMiniappSessionTokens,
  requireAuthUser,
  getDemoAccounts,
  sendVerificationCode,
  registerUser,
  loginUser,
  resetPassword,
  logoutUser,
  getMe,
  updateProfile,
  applyCertification,
  savePlot,
  deletePlot,
  listAdminFarmers,
  judgeFarmerCert,
  assertOrderOwner,
  assertPaymentOwner,
  maskPhone,
  userDto,
};
