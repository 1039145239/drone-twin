const http = require('node:http');
const fs = require('node:fs');
const nodePath = require('node:path');
const { query, testConnection } = require('./db');
const sim = require('./sim');
const { orderGroupKeySql, summarizeFulfillment } = require('./order_fulfillment');
const { normalizeBooking } = require('./dispatch_policy');
const { calcCostModel, getFullAnalytics, getOperationalMonitor, getDroneHealthProfile } = require('./analytics');
const {
  ensureAuditTable,
  ensureSettlementMetadata,
  writeAuditLog,
  getD1Overview,
  getD2Workbench,
  getPendingSettlementOrders,
  getOrderReport,
  settleOrdersBatch,
  getD3Reconcile,
  queryExportReport,
} = require('./d_service');
const { getBillingOrders, getPortsMap, orderFinancialState } = require('./order_reporting');
const { ensureMiniappPaymentTables, createMiniappPayment, confirmMiniappPayment, refundCancelledMiniappOrder } = require('./miniapp_payments');
const {
  ensureMiniappUserTables,
  resolveAuthUser,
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
} = require('./miniapp_users');
const {
  ensureAdminAuthTables,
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
} = require('./admin_auth');

function csvEscape(v) {
  let s = v == null ? '' : String(v);
  if (typeof v === 'string' && /^[\t\r\n]|^\s*[=+\-@]/.test(s) && !/^[+-]?\d+(?:\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function handleExportRequest(url, res, defaultType = 'daily') {
  const type = url?.searchParams?.get('type') === 'settlement' ? 'settlement' : defaultType;
  const from = url?.searchParams?.get('from') || '';
  const to = url?.searchParams?.get('to') || '';
  const preview = url?.searchParams?.get('preview') === '1';
  const result = await queryExportReport({ query, type, from, to });
  if (preview) return result;

  const lines = [result.headers.map(csvEscape).join(',')];
  for (const row of result.rows) lines.push(row.map(csvEscape).join(','));
  if (result.capped) lines.push([result.notice].map(csvEscape).join(','));
  const csv = '\uFEFF' + lines.join('\r\n');
  const filename = `pengchengba-${type}-${new Date().toISOString().slice(0, 10)}.csv`;

  await writeAuditLog({
    query,
    actor: 'D岗运营',
    actionType: 'export_report',
    targetId: type,
    summary: `导出${type === 'settlement' ? '结算流水' : '运营日报'} CSV（${result.notice}）`,
    meta: { type, from, to, totalRows: result.totalRows, exportedRows: result.exportedRows, capped: result.capped },
  });

  res.writeHead(200, {
    ...corsHeaders(res._req),
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
  });
  res.end(csv);
}

const ROOT = nodePath.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || process.env.WEB_PORT || 5180);

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.hdr': 'application/octet-stream',
  '.woff2': 'font/woff2',
};

function sendText(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, rawPath) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(rawPath);
  } catch {
    return sendText(res, 400, 'bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';
  const legacyRoleMatch = urlPath.match(/^\/([abcdABCD])\/?$/);
  if (legacyRoleMatch) {
    res.writeHead(302, { Location: '/?role=' + legacyRoleMatch[1].toUpperCase(), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (urlPath === '/miniapp' || urlPath === '/miniapp/') urlPath = '/miniapp.html';

  const rel = urlPath.replace(/^\/+/, '');
  const candidates = [nodePath.resolve(ROOT, rel), nodePath.resolve(ROOT, 'public', rel)];
  const tryNext = (idx) => {
    if (idx >= candidates.length) return sendText(res, 404, 'not found: ' + urlPath);
    const filePath = candidates[idx];
    if (filePath !== ROOT && !filePath.startsWith(ROOT + nodePath.sep)) {
      return sendText(res, 403, 'forbidden');
    }
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) return tryNext(idx + 1);
      const type = STATIC_MIME[nodePath.extname(filePath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath).pipe(res);
    });
  };
  tryNext(0);
}

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  const headers = {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Cache-Control': 'no-store',
  };
  if (origin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function json(res, code, data, req = res._req) {
  const body = JSON.stringify(data);
  res.writeHead(code, { ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function bookingForNewOrder(raw) {
  const now = Date.now();
  try {
    const booking = normalizeBooking(raw, now);
    if (booking.scheduledUntil && Date.parse(booking.scheduledUntil) <= now) throw new Error('预约时段已结束，请选择新的时段');
    if (booking.scheduledAt && !booking.scheduledUntil && Date.parse(booking.scheduledAt) < Math.floor(now / 60000) * 60000) {
      throw new Error('预约时间已过，请选择新的时间');
    }
    return booking;
  } catch (error) {
    error.statusCode = 400;
    throw error;
  }
}

async function getConfig() {
  const rows = await query('SELECT `key`, value FROM config');
  const out = {};
  for (const r of rows) {
    let v = r.value;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        /* 保持字符串 */
      }
    }
    out[r.key] = v;
  }
  return out;
}

const routes = {
  '/api/health': async () => {
    const v = await testConnection();
    return { ok: true, mysql: v.v, charset: v.cs, uptime: process.uptime() };
  },

  '/api/config': async () => ({ config: await getConfig() }),

  '/api/overview': async () => {
    const rows = await query(`
      SELECT
        (SELECT COUNT(*) FROM drone)                                    AS drone_total,
        (SELECT COUNT(*) FROM drone WHERE status='enroute')             AS drone_flying,
        (SELECT COUNT(*) FROM drone WHERE status IN ('idle','charging'))AS drone_idle,
        (SELECT COUNT(*) FROM delivery_order WHERE status='pending')    AS order_pending,
        (SELECT COUNT(*) FROM delivery_order WHERE status='in_flight')  AS order_inflight,
        (SELECT COUNT(*) FROM delivery_order WHERE status='delivered')  AS order_delivered,
        (SELECT COUNT(*) FROM delivery_order)                           AS order_total,
        (SELECT COUNT(*) FROM event_log WHERE ts >= NOW() - INTERVAL 1 HOUR) AS event_1h
    `);
    return { overview: rows[0], ts: Date.now() };
  },

  '/api/vertiports': async () => {
    const rows = await query(
      'SELECT id, name, village_id, poi_type, lon, lat, alt_m, role, capacity, status FROM vertiport ORDER BY id'
    );
    return { vertiports: rows };
  },

  '/api/cost': async () => {
    const rows = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
    const p = rows[0] || null;
    if (!p) return { param: null, calc: null };
    const m = calcCostModel(p);
    return {
      param: m.param,
      calc: {
        depreciation: m.depreciation,
        annualBattery: m.annualBattery,
        fixed: m.fixedTotal,
        perTrip: m.perTripCost,
        margin: m.margin,
        breakeven: m.breakeven,
      },
    };
  },

  '/api/villages': async () => {
    const rows = await query(
      'SELECT id, name, level, lon, lat, visible FROM village WHERE visible = 1 AND lon IS NOT NULL ORDER BY id'
    );
    return { villages: rows };
  },

  '/api/drones': async () => {
    const rows = await query(
      `SELECT id, model, status, battery_pct, payload_kg, home_vertiport, current_task_id, updated_at
       FROM drone ORDER BY id`
    );
    return { drones: rows };
  },

  '/api/orders': async (url) => {
    const status = url.searchParams.get('status');
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const baseSql = `
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.deadline, o.status, o.extra, o.created_at,
             o.confirm_status, o.dispatch_hold, o.dispatch_mode,
             vp1.name AS from_name, vp2.name AS to_name,
             t.drone_id, t.status AS task_status
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      LEFT JOIN task t ON t.order_id = o.id
    `;
    const rows = status
      ? await query(
          `${baseSql} WHERE o.status = ? ORDER BY o.created_at DESC LIMIT ${limit}`,
          [status]
        )
      : await query(
          `${baseSql} ORDER BY o.created_at DESC LIMIT ${limit}`
        );

    const memMap = new Map(sim.state.orders.map((m) => [m.id, m]));
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      let extra = {};
      try { extra = r.extra ? (typeof r.extra === 'string' ? JSON.parse(r.extra) : r.extra) : {}; } catch {}
      const mem = memMap.get(r.id);
      const effStatus = r.status === 'cancelled' ? r.status : (mem?.status ?? r.status);
      const confirmStatus = mem?.confirmStatus ?? r.confirm_status ?? (effStatus === 'pending' ? 'unconfirmed' : 'confirmed');
      let chainStage = '待确认';
      if (effStatus === 'delivered') chainStage = '已回单';
      else if (effStatus === 'in_flight') chainStage = '作业中';
      else if (effStatus === 'awaiting_b') chainStage = '已派单（待B确认）';
      else if (effStatus === 'assigned') chainStage = mem?.bConfirmed ? 'B已接单' : '已派单（备飞）';
      else if (effStatus === 'cancelled') chainStage = '已取消';
      else if (effStatus === 'pending' && confirmStatus !== 'unconfirmed') {
        const queuedForB = !(mem?.hold ?? Boolean(r.dispatch_hold)) && (mem?.dispatchMode ?? r.dispatch_mode) === 'confirm_b';
        chainStage = queuedForB ? '待派给 B 岗' : '待撮合';
      }

      out.push({
        ...r,
        extra,
        status: effStatus,
        confirmStatus,
        dispatchMode: mem?.dispatchMode ?? r.dispatch_mode ?? (effStatus === 'pending' ? 'confirm_b' : 'auto'),
        hold: mem?.hold ?? (confirmStatus === 'unconfirmed' || Boolean(r.dispatch_hold)),
        bConfirmed: !!mem?.bConfirmed,
        assignedDrone: mem?.assignedDrone || r.drone_id || null,
        aborted: !!mem?.aborted,
        reason: mem?.reason || null,
        taskChainStage: chainStage,
      });
    }
    return { orders: out };
  },

  '/api/orders/score': async (url) => {
    const orderId = url.searchParams.get('orderId');
    if (!orderId) throw Object.assign(new Error('缺少 orderId'), { statusCode: 400 });
    return sim.scoreForOrder(orderId, url.searchParams.get('mode') ?? undefined);
  },

  /** 运力池：按状态分组 */
  '/api/capacity': async () => {
    const byStatus = await query(
      `SELECT status, COUNT(*) AS count, ROUND(AVG(battery_pct),1) AS avg_battery,
              ROUND(SUM(payload_kg),1) AS total_payload
       FROM drone GROUP BY status`
    );
    const [[totals]] = [
      await query(
        `SELECT COUNT(*) AS total, ROUND(AVG(battery_pct),1) AS avg_battery,
                SUM(CASE WHEN status IN ('idle','charging') THEN 1 ELSE 0 END) AS available
         FROM drone`
      ),
    ];
    return { totals: totals[0], byStatus };
  },

  '/api/events': async (url) => {
    const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
    const rows = await query(
      `SELECT id, ts, drone_id, task_id, kind, severity, payload
       FROM event_log ORDER BY ts DESC LIMIT ${limit}`
    );
    return { events: rows };
  },

  // 待回单（已送达但未结算）
  '/api/settle/pending': async () => {
    return { orders: await getPendingSettlementOrders(query, 20) };
  },

  // 今日报表
  '/api/report': async () => getOrderReport(query),

  // 回放：取最近 N 分钟的遥测，按秒聚合成帧
  '/api/replay': async (url) => {
    const sec = Math.min(Number(url.searchParams.get('sec') || 300), 1800);
    const rows = await query(
      `SELECT drone_id, UNIX_TIMESTAMP(ts) AS t, lon, lat, alt_m, speed_mps, battery
       FROM telemetry_1s
       WHERE ts >= NOW() - INTERVAL ? SECOND
       ORDER BY ts ASC
       LIMIT 40000`,
      [sec]
    ).catch(() => []);
    const byT = new Map();
    for (const r of rows) {
      const t = Number(r.t) * 1000;
      if (!byT.has(t)) byT.set(t, []);
      byT.get(t).push({
        id: r.drone_id,
        lon: Number(r.lon),
        lat: Number(r.lat),
        alt: Number(r.alt_m),
        heading: 0,
        status: Number(r.speed_mps) > 0 ? 'enroute' : 'idle',
        battery: Number(r.battery),
      });
    }
    const frames = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([ts, drones]) => ({ ts, drones }));
    const events = await query(
      `SELECT id, UNIX_TIMESTAMP(ts) AS t, drone_id, kind, severity, payload
       FROM event_log WHERE ts >= NOW() - INTERVAL ? SECOND ORDER BY ts ASC LIMIT 300`,
      [sec]
    ).catch(() => []);
    return {
      frames,
      seconds: sec,
      events: events.map((e) => ({
        id: e.id,
        ts: Number(e.t) * 1000,
        droneId: e.drone_id,
        kind: e.kind,
        severity: Number(e.severity) || 1,
        payload: e.payload,
      })),
    };
  },

  // 报表导出（CSV，带 BOM，Excel 直接打开不乱码）
  '/api/report/export': async (url, res) => handleExportRequest(url, res, 'daily'),

  // D 岗三屏接口（D1 / D2 / D3 / 导出预览与下载）
  '/api/d/d1-overview': async () => getD1Overview({ query, simState: sim.state }),
  '/api/d/d2-workbench': async (url) => getD2Workbench({ query, filter: url?.searchParams?.get('filter') || 'all' }),
  '/api/d/d3-reconcile': async () => getD3Reconcile({ query, simState: sim.state }),
  '/api/d/export': async (url, res) => handleExportRequest(url, res, 'daily'),

  '/api/snapshot': async () => sim.snapshot(),

  '/api/admin/debug/snapshot': async () => sim.snapshot(),

  '/api/zones': async () => ({ zones: sim.state.noflyZones }),

  '/api/admin/auth/demo-accounts': async () => ({ accounts: getDemoAdminAccounts() }),

  '/api/admin/auth/me': async (url, res, req) => {
    const sess = await resolveAdminSession(query, req);
    return sess ? { authenticated: true, user: sess.user } : { authenticated: false, user: null };
  },

  '/api/admin/users': async () => listAdminUsers(query),

  '/api/a/ledger': async () => ({ devices: sim.getLedger() }),

  '/api/a/analytics': async (url) => {
    const overrides = {};
    if (url?.searchParams?.has('batteryDeltaPct')) overrides.batteryDeltaPct = Number(url.searchParams.get('batteryDeltaPct'));
    if (url?.searchParams?.has('dailySorties')) overrides.dailySorties = Number(url.searchParams.get('dailySorties'));
    if (url?.searchParams?.has('unitPrice')) overrides.unitPrice = Number(url.searchParams.get('unitPrice'));
    return getFullAnalytics({ query, simState: sim.state, overrides });
  },

  '/api/a/monitor': async () => getOperationalMonitor({
    query, simState: sim.state, stream: { clientCount: sseClients.size, lastFrameAt: lastSseFrameAt },
  }),

  '/api/b/maint-advice': async () => {
    const an = await getFullAnalytics({ query, simState: sim.state });
    return { advice: an.forB || [] };
  },

  '/api/pilot/my-devices': async (url) => ({
    devices: sim.getPilotDevices({
      phone: url.searchParams.get('phone') || '',
      droneId: url.searchParams.get('droneId') || '',
    }),
  }),

  '/api/admin/farmers': async () => listAdminFarmers(query),

  '/api/miniapp/auth/demo-accounts': async () => getDemoAccounts(query),

  '/api/miniapp/me': async (url, res, req) => {
    const { user } = await requireAuthUser(query, req);
    return getMe(query, user);
  },

  // ---- 农户端微信小程序专用读接口 ----
  '/api/miniapp/home': async () => {
    const ports = await query(
      "SELECT id, name, village_id, poi_type, lon, lat, role, status FROM vertiport WHERE role<>'standby' ORDER BY id"
    );
    const drones = [...sim.state.drones.values()];
    const available = drones.filter((d) => d.phase === 'idle' || d.phase === 'charging').length;
    const flying = drones.filter((d) => d.phase === 'enroute' || d.phase === 'returning' || d.phase === 'takeoff').length;
    return {
      location: '彭城坝低空农服示范区',
      availableDrones: available,
      totalDrones: drones.length,
      flyingDrones: flying,
      etaMin: available > 0 ? 8 : 18,
      vertiports: ports,
      pricing: {
        lift: { label: '无人机吊运', base: 80, baseKg: 5, perKg: 5, baseKm: 3, perKm: 7, unit: 'kg', maxLoad: 95 },
        spray: { label: '无人机打药', base: 30, perAcre: 14, unit: '亩', minAcre: 3 },
        spread: { label: '无人机撒肥', base: 25, perAcre: 11, perKg: 0.6, unit: '亩', minAcre: 3 },
      },
      weather: {
        suitable: true,
        badge: '适飞 · 优',
        tempC: 19,
        wind: '东南风 2 级 (2.4 m/s)',
        humidity: '58%',
        rainProb: '5%',
        summary: '未来 6 小时无降水、风速平缓，非常适合植保打药与山地吊运',
        hourly: [
          { time: '现在', icon: 'sun', temp: 19, rain: '5%', wind: '2.4m/s', ok: true },
          { time: '+2h', icon: 'cloud-sun', temp: 20, rain: '10%', wind: '2.8m/s', ok: true },
          { time: '+4h', icon: 'cloud-sun', temp: 18, rain: '15%', wind: '3.1m/s', ok: true },
          { time: '+6h', icon: 'cloud', temp: 16, rain: '25%', wind: '3.5m/s', ok: true },
          { time: '+12h', icon: 'rain', temp: 14, rain: '65%', wind: '4.6m/s', ok: false },
          { time: '+24h', icon: 'sun', temp: 21, rain: '8%', wind: '2.1m/s', ok: true },
        ],
      },
    };
  },

  '/api/miniapp/orders': async (url, res, req) => {
    const { user } = await requireAuthUser(query, req);
    const requestedLimit = Number(url.searchParams.get('limit') || 60);
    const limit = Number.isInteger(requestedLimit) ? Math.min(120, Math.max(1, requestedLimit)) : 60;
    const rows = await query(`
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
             ${orderGroupKeySql} AS order_group,
             vp1.name AS from_name, vp2.name AS to_name,
             t.drone_id, t.status AS task_status
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      LEFT JOIN task t ON t.order_id = o.id
      WHERE ${orderGroupKeySql} IN (
        SELECT order_group FROM (
          SELECT ${orderGroupKeySql} AS order_group, MAX(o.created_at) AS newest
          FROM delivery_order o
          WHERE o.extra->>'$.source' = 'miniapp'
            AND o.extra->>'$.userId' = ?
          GROUP BY order_group
          ORDER BY newest DESC, order_group
          LIMIT ?
        ) recent_groups
      )
      ORDER BY o.created_at DESC, t.planned_depart DESC
    `, [user.id, limit]);

    const parsedRows = [];
    const seenOrderIds = new Set();
    for (const r of rows) {
      if (seenOrderIds.has(r.id)) continue;
      seenOrderIds.add(r.id);
      let extra = {};
      if (r.extra) {
        try {
          extra = typeof r.extra === 'string' ? JSON.parse(r.extra) : r.extra;
        } catch {
          extra = {};
        }
      }
      if (extra.source !== 'miniapp' || extra.userId !== user.id) continue;
      parsedRows.push({ r, extra });
    }

    // 将同一拆单组（splitGroupId）的多个后台架次聚合为小程序里的一笔主订单
    const groupMap = new Map();
    const orderedGroups = [];
    for (const entry of parsedRows) {
      const gKey = entry.r.order_group;
      let grp = groupMap.get(gKey);
      if (!grp) {
        grp = [];
        groupMap.set(gKey, grp);
        orderedGroups.push(grp);
      }
      grp.push(entry);
    }

    const snap = sim.snapshot();
    const billing = parsedRows.length
      ? await getBillingOrders(query, await getPortsMap(query), parsedRows.map(({ r }) => r.id))
      : [];
    const billingById = new Map(billing.map((order) => [order.id, order]));
    const items = [];
    let activeCount = 0;
    let creditCount = 0;
    let creditAmount = 0;
    let unpaidCount = 0;
    let totalAcres = 0;
    let totalKg = 0;

    for (const grp of orderedGroups) {
      if (items.length >= limit) break;
      grp.sort((a, b) => (Number(a.extra.splitIdx || 1) - Number(b.extra.splitIdx || 1)) || a.r.id.localeCompare(b.r.id));
      const { r, extra } = grp[0];
      const members = grp;
      const progress = summarizeFulfillment(grp.map((x) => ({ status: x.r.status, extra: x.extra })));
      const aggStatus = progress.status;

      const serviceType = extra.serviceType || 'lift';
      const totalWeightKg = Number(
        extra.originalKg || extra.totalKg || members.reduce((s, x) => s + Number(x.r.weight_kg || 0), 0)
      );
      const billed = billingById.get(r.id);
      if (!billed) continue;
      const amount = billed.quote;
      const finance = orderFinancialState(billed);
      const payMode = billed.payMode;
      const canSettle = finance.canPay && finance.settlementStatus === 'pending';
      const isCreditPending = payMode === 'credit' && canSettle;
      const isUnpaid = payMode !== 'credit' && canSettle;
      const isActive = progress.inProgress;

      if (extra.source === 'miniapp' || items.length < 25) {
        if (isActive) activeCount++;
        if (isCreditPending) {
          creditCount++;
          creditAmount += finance.outstandingAmount;
        }
        if (isUnpaid) unpaidCount++;
        if (aggStatus !== 'cancelled') {
          totalAcres += Number(extra.acreage || 0);
          totalKg += totalWeightKg;
        }
      }

      const isDeliveryLeg = (d) => d && !['hovering', 'returning', 'landing', 'idle', 'charging'].includes(d.status);
      const sorties = members.map((x, idx) => {
        const arrived = x.r.status === 'delivered' || x.r.status === 'cancelled';
        const rawLive = arrived ? null : (snap.drones.find((d) => d.orderId === x.r.id)
          || (x.r.drone_id ? snap.drones.find((d) => d.id === x.r.drone_id && d.orderId === x.r.id) : null));
        const liveD = isDeliveryLeg(rawLive) ? rawLive : null;
        return {
          orderId: x.r.id,
          splitIdx: Number(x.extra.splitIdx || idx + 1),
          weightKg: Number(x.r.weight_kg || 0),
          status: x.r.status,
          droneId: liveD?.id || x.r.drone_id || null,
          dronePhase: liveD?.status || null,
          droneStage: liveD?.stage || null,
          legTarget: liveD?.legTarget || 'dest',
          legDistM: arrived ? 0 : (liveD ? (liveD.legDistM ?? liveD.distToDestM) : null),
          legEtaSec: arrived ? 0 : (liveD ? (liveD.legEtaSec ?? liveD.etaSec) : null),
          distToDestM: arrived ? 0 : (liveD ? liveD.distToDestM : null),
          etaSec: arrived ? 0 : (liveD ? liveD.etaSec : null),
        };
      });

      const droneIds = [...new Set(sorties.map((s) => s.droneId).filter(Boolean))];
      const activeSorties = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled');
      const liveMasterSortie = activeSorties.find((s) => s.dronePhase && s.distToDestM != null) || activeSorties[0] || sorties[0];
      const liveFirstDrone = liveMasterSortie?.droneId
        ? snap.drones.find((d) => d.id === liveMasterSortie.droneId && d.orderId === liveMasterSortie.orderId)
        : null;
      const allActivePickup = activeSorties.some((s) => s.legTarget === 'pickup' && s.legDistM != null)
        && activeSorties.every((s) => s.legTarget === 'pickup' || s.legDistM == null);
      const activeDistList = (allActivePickup
        ? activeSorties.map((s) => s.legDistM)
        : activeSorties.map((s) => (s.legTarget === 'dest' ? (s.legDistM ?? s.distToDestM) : s.distToDestM))
      ).filter((v) => v != null);
      const activeEtaList = (allActivePickup
        ? activeSorties.map((s) => s.legEtaSec)
        : activeSorties.map((s) => (s.legTarget === 'dest' ? (s.legEtaSec ?? s.etaSec) : s.etaSec))
      ).filter((v) => v != null);
      const deliveredCount = progress.deliveredCount;

      const item = {
        id: r.id,
        serviceType,
        serviceLabel: serviceType === 'spray' ? '无人机打药' : serviceType === 'spread' ? '无人机撒肥' : '无人机吊运',
        priority: r.priority,
        fromPort: r.from_port,
        toPort: r.to_port,
        fromName: r.from_name || r.from_port,
        toName: r.to_name || r.to_port,
        plotName: extra.plotName || r.to_name || r.to_port,
        weightKg: Number(totalWeightKg.toFixed(1)),
        acreage: Number(extra.acreage || 0),
        crop: extra.crop || '',
        material: extra.material || '',
        schedule: extra.schedule || '立即出发',
        scheduledAt: extra.scheduledAt ?? null,
        scheduledUntil: extra.scheduledUntil ?? null,
        remark: extra.remark || '',
        farmerName: extra.farmerName || '彭城坝农户',
        source: extra.source || 'dispatch',
        status: aggStatus,
        legTarget: allActivePickup ? 'pickup' : 'dest',
        droneId: liveMasterSortie?.droneId || droneIds[0] || null,
        droneIds,
        sortieCount: progress.sortieCount,
        deliveredCount,
        cancelledCount: progress.cancelledCount,
        canCancel: progress.canCancel,
        canSettle,
        isActive,
        ...finance,
        sorties,
        amount,
        payMode,
        isCreditPending,
        isUnpaid,
        createdAt: r.created_at,
      };

      if (liveFirstDrone) {
        item.dronePhase = liveFirstDrone.status;
        item.droneStage = liveFirstDrone.stage;
        item.droneLon = liveFirstDrone.lon;
        item.droneLat = liveFirstDrone.lat;
        item.droneAlt = liveFirstDrone.alt;
        item.droneHeading = liveFirstDrone.heading;
        item.droneBattery = liveFirstDrone.battery;
      }
      if (activeDistList.length) {
        item.distToDestM = Math.max(...activeDistList);
      } else if (aggStatus === 'delivered') {
        item.distToDestM = 0;
      }
      if (activeEtaList.length) {
        item.etaSec = Math.max(...activeEtaList);
      } else if (aggStatus === 'delivered') {
        item.etaSec = 0;
      }
      items.push(item);
    }

    return {
      orders: items,
      stats: {
        total: items.length,
        active: activeCount,
        creditCount,
        creditAmount: Number(creditAmount.toFixed(2)),
        unpaidCount,
        totalAcres: Number(totalAcres.toFixed(1)),
        totalKg: Number(totalKg.toFixed(1)),
      },
    };
  },

  // 实时追踪单笔订单（供小程序美团式地图追踪页面调用）
  '/api/miniapp/order/track': async (url, res, req) => {
    const { user } = await requireAuthUser(query, req);
    const orderId = url.searchParams.get('id');
    if (!orderId) throw new Error('缺少 id');
    await assertOrderOwner(query, orderId, user);
    const rows = await query(`
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
             vp1.name AS from_name, vp1.lon AS from_lon, vp1.lat AS from_lat,
             vp2.name AS to_name, vp2.lon AS to_lon, vp2.lat AS to_lat,
             t.drone_id
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      LEFT JOIN task t ON t.order_id = o.id
      WHERE o.id = ?
      LIMIT 1
    `, [orderId]);
    const r = rows[0];
    if (!r) throw new Error('订单不存在');
    let extra = {};
    try { extra = r.extra ? (typeof r.extra === 'string' ? JSON.parse(r.extra) : r.extra) : {}; } catch {}

    let groupRows = [r];
    if (extra.splitGroupId) {
      const sibs = await query(`
        SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
               vp1.name AS from_name, vp1.lon AS from_lon, vp1.lat AS from_lat,
               vp2.name AS to_name, vp2.lon AS to_lon, vp2.lat AS to_lat,
               t.drone_id
        FROM delivery_order o
        LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
        LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
        LEFT JOIN task t ON t.order_id = o.id
        WHERE ${orderGroupKeySql} = (SELECT ${orderGroupKeySql} FROM delivery_order o WHERE o.id=?)
        ORDER BY o.created_at ASC, o.id ASC, (t.status = 'done') DESC, t.planned_depart DESC
      `, [r.id]);
      if (sibs.length) {
        const uniqSibs = [];
        const seenSibIds = new Set();
        for (const sr of sibs) {
          if (seenSibIds.has(sr.id)) continue;
          seenSibIds.add(sr.id);
          let se = {};
          try { se = sr.extra ? (typeof sr.extra === 'string' ? JSON.parse(sr.extra) : sr.extra) : {}; } catch {}
          uniqSibs.push({ ...sr, _extra: se });
        }
        groupRows = uniqSibs.sort((a, b) => (Number(a._extra.splitIdx || 1) - Number(b._extra.splitIdx || 1)) || a.id.localeCompare(b.id));
      }
    } else {
      groupRows = [{ ...r, _extra: extra }];
    }

    const masterRow = groupRows[0];
    const masterExtra = masterRow._extra || extra;
    const ports = await query("SELECT id, name, lon, lat FROM vertiport WHERE role<>'standby' ORDER BY id");
    const [billed] = await getBillingOrders(query, new Map(ports.map((port) => [port.id, port])), [masterRow.id]);
    const snap = sim.snapshot();

    const R = 6371000, rad = Math.PI / 180;
    const hav = (la1, lo1, la2, lo2) => {
      const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
      const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(a));
    };

    const totalDistM = Math.max(100, Math.round(hav(Number(masterRow.from_lat), Number(masterRow.from_lon), Number(masterRow.to_lat), Number(masterRow.to_lon))));
    const members = groupRows;
    const progress = summarizeFulfillment(groupRows.map((sr) => ({ status: sr.status, extra: sr._extra })));
    const aggStatus = progress.status;

    const isDeliveryLeg = (d) => d && !['hovering', 'returning', 'landing', 'idle', 'charging'].includes(d.status);
    const sorties = members.map((sr, idx) => {
      const arrived = sr.status === 'delivered' || sr.status === 'cancelled';
      const rawLive = arrived ? null : (snap.drones.find((d) => d.orderId === sr.id)
        || (sr.drone_id ? snap.drones.find((d) => d.id === sr.drone_id && d.orderId === sr.id) : null));
      const liveDrone = isDeliveryLeg(rawLive) ? rawLive : null;
      const fallbackDrone = !arrived && sr.drone_id ? snap.drones.find((d) => d.id === sr.drone_id) : null;
      const dist = arrived ? 0 : (liveDrone ? liveDrone.distToDestM : totalDistM);
      const eta = arrived ? 0 : (liveDrone ? liveDrone.etaSec : null);
      return {
        orderId: sr.id,
        splitIdx: Number(sr._extra?.splitIdx || idx + 1),
        weightKg: Number(sr.weight_kg),
        status: sr.status,
        droneId: liveDrone?.id || sr.drone_id || null,
        legTarget: liveDrone?.legTarget || 'dest',
        legDistM: arrived ? 0 : (liveDrone ? (liveDrone.legDistM ?? liveDrone.distToDestM) : totalDistM),
        legEtaSec: arrived ? 0 : (liveDrone ? (liveDrone.legEtaSec ?? liveDrone.etaSec) : null),
        distToDestM: dist,
        etaSec: eta,
        drone: arrived
          ? null
          : (liveDrone || (fallbackDrone && isDeliveryLeg(fallbackDrone) ? { ...fallbackDrone, idleFallback: true, orderId: sr.id } : null)),
      };
    });

    const activeDrones = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled').map((s) => s.drone).filter((d) => d && !d.idleFallback);
    const allTrackDrones = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled').map((s) => s.drone).filter(Boolean);
    const droneActive = activeDrones[0] || null;
    const liveDroneFallback = allTrackDrones[0] || null;

    const undelivered = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled');
    const allPickup = undelivered.some((s) => s.legTarget === 'pickup') && undelivered.every((s) => s.legTarget === 'pickup' || !s.drone);
    const distToDestM = aggStatus === 'delivered'
      ? 0
      : (undelivered.length
          ? Math.max(...undelivered.map((s) => (allPickup ? (s.legDistM ?? totalDistM) : (s.distToDestM ?? totalDistM))))
          : totalDistM);
    const etaVals = undelivered.map((s) => (allPickup ? s.legEtaSec : s.etaSec)).filter((v) => v != null && v > 0);
    const etaSec = aggStatus === 'delivered' || aggStatus === 'cancelled' ? 0 : (etaVals.length ? Math.max(...etaVals) : null);
    const pctSum = sorties.reduce((sum, s) => {
      if (s.status === 'delivered') return sum + 100;
      if (s.status === 'pending' || s.status === 'cancelled') return sum;
      const spct = Math.max(5, Math.min(98, Math.round((1 - (s.distToDestM ?? totalDistM) / Math.max(totalDistM, s.distToDestM ?? totalDistM)) * 100)));
      return sum + spct;
    }, 0);
    const progressPct = aggStatus === 'delivered' ? 100
      : Math.min(99, Math.round(pctSum / Math.max(1, progress.sortieCount)));

    const deliveredCount = progress.deliveredCount;
    let stageLabel = '等待附近飞手接单';
    if (aggStatus === 'pending' && masterExtra.paymentRequired && !billed?.fullyPaid) stageLabel = '等待支付成功后安排作业';
    else if (aggStatus === 'delivered') stageLabel = sorties.length > 1 ? `全部 ${sorties.length} 架次已送达 / 作业完成` : '已送达 / 作业完成';
    else if (aggStatus === 'cancelled') stageLabel = '订单已取消';
    else if (aggStatus === 'partial') stageLabel = `合运部分取消 · 已送达 ${deliveredCount}/${progress.sortieCount} · 已取消 ${progress.cancelledCount} 架次`;
    else if (progress.sortieCount > 1) stageLabel = `合运进度 · 已送达 ${deliveredCount}/${progress.sortieCount} 架次`;
    else if (droneActive) {
      if (droneActive.status === 'loading') stageLabel = droneActive.stage === 'to_dest' ? '已抵达起运点，装货中' : '飞手已接单，正在装机备飞';
      else if (droneActive.status === 'takeoff') stageLabel = '无人机正在起飞爬升';
      else if (droneActive.stage === 'to_pickup') stageLabel = '飞手已接单，正在飞往取货点';
      else if (droneActive.stage === 'to_dest') stageLabel = '飞行途中，正在直奔目的地';
      else if (droneActive.status === 'hovering') stageLabel = '已到达目标点，正在现场作业';
    } else if (aggStatus === 'assigned' || aggStatus === 'in_flight') {
      stageLabel = '飞手已接单，正在执行任务';
    }

    const serviceType = masterExtra.serviceType || 'lift';
    const totalWeightKg = Number(masterExtra.originalKg || masterExtra.totalKg || members.reduce((s, x) => s + Number(x.weight_kg || 0), 0));
    return {
      order: {
        id: masterRow.id,
        serviceType,
        serviceLabel: serviceType === 'spray' ? '无人机打药' : serviceType === 'spread' ? '无人机撒肥' : '无人机吊运',
        status: aggStatus,
        weightKg: Number(totalWeightKg.toFixed(1)),
        acreage: Number(masterExtra.acreage || 0),
        crop: masterExtra.crop || '',
        plotName: masterExtra.plotName || masterRow.to_name,
        amount: billed?.quote ?? Number(masterExtra.amount ?? 80),
        payMode: masterExtra.payMode || 'wechat',
        ...(billed ? orderFinancialState(billed) : {}),
        splitCount: progress.sortieCount,
        deliveredCount,
        cancelledCount: progress.cancelledCount,
        sorties: sorties.map(({ drone, ...rest }) => rest),
        from: { id: masterRow.from_port, name: masterRow.from_name, lon: Number(masterRow.from_lon), lat: Number(masterRow.from_lat) },
        to: { id: masterRow.to_port, name: masterRow.to_name, lon: Number(masterRow.to_lon), lat: Number(masterRow.to_lat) },
      },
      drone: droneActive || liveDroneFallback || null,
      drones: allTrackDrones,
      tracking: {
        legTarget: allPickup ? 'pickup' : 'dest',
        distToDestM,
        totalDistM,
        etaSec,
        progressPct,
        stageLabel,
      },
      ports: ports.map((p) => ({ id: p.id, name: p.name, lon: Number(p.lon), lat: Number(p.lat) })),
    };
  },
};


// ---------------- 写接口 ----------------
const posts = {
  // 成本参数写回数据库，并留一条修改历史（改了什么、旧值→新值、什么时候）
  '/api/cost/param': async (body) => {
    await query(`CREATE TABLE IF NOT EXISTS cost_param_history (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      ts DATETIME(3) NOT NULL,
      field VARCHAR(32) NOT NULL,
      old_value DECIMAL(12,2) NULL,
      new_value DECIMAL(12,2) NULL,
      actor VARCHAR(32) DEFAULT 'A',
      KEY idx_cph_ts (ts)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const rows = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
    const old = rows[0];
    if (!old) throw new Error('cost_param 为空');

    const fields = [
      'purchase_price', 'amort_years', 'battery_price', 'battery_count', 'battery_cycles',
      'insurance_year', 'pilot_year', 'annual_trips', 'revenue_trip',
    ];
    const sets = [];
    const vals = [];
    for (const f of fields) {
      if (body[f] == null) continue;
      const nv = Number(body[f]);
      if (!Number.isFinite(nv) || nv < 0) continue;
      if (Number(old[f]) !== nv) {
        sets.push(`${f}=?`);
        vals.push(nv);
        await query(
          'INSERT INTO cost_param_history (ts,field,old_value,new_value) VALUES (?,?,?,?)',
          [new Date(), f, Number(old[f]), nv]
        );
      }
    }
    if (sets.length) {
      vals.push(old.id);
      await query(`UPDATE cost_param SET ${sets.join(',')} WHERE id=?`, vals);
      await sim.refreshDispatchCostModel();
      await writeAuditLog({
        query,
        actor: 'A岗运营',
        actionType: 'cost_param_update',
        targetId: 'cost_param',
        summary: `调整成本模型参数 ${sets.length} 项（含 ${sets.slice(0, 2).join(', ')}）`,
      });
    }
    return { ok: true, changed: sets.length };
  },

  // 回单结算：按公式计费并写入 settlement + audit_log
  '/api/settle': async (body) => {
    const orderId = body.orderId;
    if (!orderId) throw new Error('缺少 orderId');
    const r = await settleOrdersBatch({ query, orderIds: [orderId], actor: body.actor, batchId: body.batchId });
    const item = r.items[0];
    return { ok: true, orderId: item.orderId, kg: item.kg, km: item.km, amount: item.amount, actor: r.actor, batchId: r.batchId };
  },

  '/api/d/settle-batch': async (body) => settleOrdersBatch({
    query,
    orderIds: body?.orderIds || [],
    actor: body?.actor,
    batchId: body?.batchId,
  }),

  // 改派：弃单重新分配
  '/api/orders/redispatch': async (body) => {
    if (!body.orderId) throw new Error('缺少 orderId');
    const r = await sim.redispatch(body.orderId);
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_redispatch',
      targetId: body.orderId,
      summary: `订单 ${body.orderId} 执行改派补派`,
    });
    return r;
  },

  // 冲突处置：descend 降高 / avoid 避让 / hold 悬停
  '/api/conflict/resolve': async (body) => {
    if (!body.a || !body.b) throw new Error('缺少冲突机对');
    return sim.resolveConflict(body.a, body.b, body.action || 'descend');
  },

  // 演示用：把一架在飞的机电池打到 8%，触发弃单
  '/api/demo/abort': async () => sim.injectAbort(),

  // 演示用：注入一次近距离冲突
  '/api/demo/conflict': async () => sim.injectConflict(),

  // 手动接管：{droneId, on:true/false} 或 {droneId, heading, speed, climb}
  '/api/drone/manual': async (body) => {
    if (!body.droneId) throw new Error('缺少 droneId');
    return sim.manualControl(body.droneId, body);
  },

  // 仿真倍速切换：{ scale: 1 | 2 | 3 }
  '/api/sim/speed': async (body) => sim.setTimeScale(body?.scale),

  // C 岗订单确认模式切换：{ autoConfirm: boolean, defaultDispatchMode?: 'auto'|'confirm_b' }
  '/api/orders/confirm-mode': async (body) =>
    sim.setConfirmMode(body?.autoConfirm, body?.defaultDispatchMode),

  // C 岗手动确认订单：{ orderId, action: 'match' | 'to_b' | 'auto_dispatch', droneId? }
  '/api/orders/confirm': async (body) => {
    if (!body?.orderId) throw new Error('缺少 orderId');
    const r = await sim.confirmOrder(body.orderId, body.action || 'match', body.droneId || null, body.mode);
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_confirm',
      targetId: body.orderId,
      summary: `订单 ${body.orderId} 确认放行（${body.action || 'match'}）`,
    });
    return r;
  },

  // 地面指令：return 返航 / land 原地降落
  '/api/drone/cmd': async (body) => {
    if (!body.droneId) throw new Error('缺少 droneId');
    if (!body.cmd) throw new Error('缺少 cmd');
    return sim.droneCommand(body.droneId, body.cmd, { source: body.source || 'B' });
  },

  // 新建一单（C 岗新建撮合 或 D 岗直播来单）
  '/api/orders/new': async (body) => {
    const ports = await query("SELECT id, name, role FROM vertiport WHERE role<>'standby' ORDER BY id");
    const ids = ports.map((p) => p.id);
    const portById = new Map(ports.map((p) => [p.id, p]));
    const from = body.from_port && ids.includes(body.from_port) ? body.from_port : ids[Math.floor(Math.random() * ids.length)];
    let to = body.to_port && ids.includes(body.to_port) ? body.to_port : ids[Math.floor(Math.random() * ids.length)];
    if (to === from) to = ids.find((x) => x !== from) || to;
    const weight = Number(body.weight_kg) > 0 ? Number(body.weight_kg) : Math.round(8 + Math.random() * 34);
    const source = body.source === 'd_live' ? 'd_live' : (body.source || 'dispatch');
    const serviceType = ['lift', 'spray', 'spread'].includes(body.serviceType) ? body.serviceType : 'lift';
    const extra = {
      source,
      serviceType,
      ...bookingForNewOrder(body.schedule),
      farmerName: String(body.receiverName || (source === 'd_live' ? '直播间农户·李大姐' : '彭城坝合作社')).slice(0, 24),
      farmerPhone: String(body.receiverPhone || '139****8412').slice(0, 20),
      cargoName: String(body.cargoName || (serviceType === 'spray' ? '叶面肥药液' : serviceType === 'spread' ? '有机底肥' : '冷链鲜果')).slice(0, 32),
      plotName: String(body.plotName || portById.get(to)?.name || to).slice(0, 48),
      acreage: serviceType === 'lift' ? 0 : Number(body.acreage || 12),
    };
    const isScorePreview = body.hold === true || (body.hold !== false && source !== 'd_live');
    const order = sim.addManualOrder({
      from_port: from,
      to_port: to,
      weight_kg: weight,
      priority: body.priority === 'urgent' ? 'urgent' : 'normal',
      extra,
      hold: isScorePreview ? true : undefined,
      confirmStatus: isScorePreview ? 'confirmed' : undefined,
    });
    const [scored] = await Promise.all([sim.scoreForOrder(order.id), order._insertPromise]);
    return scored;
  },

  // 人工确认派单（支持 mode: 'auto' 自动飞行 | 'confirm_b' B岗确认）
  '/api/orders/dispatch': async (body) => {
    const orderId = body.orderId;
    if (!orderId) throw new Error('缺少 orderId');
    const r = await sim.dispatchManual(orderId, body.droneId || null, body.mode || 'auto');
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_dispatch',
      targetId: orderId,
      summary: `订单 ${orderId} 手动派给 ${r.droneId || body.droneId || '优选机'}（${body.mode || 'auto'}）`,
    });
    return { ok: true, ...r };
  },

  '/api/orders/release': async (body) => {
    if (!body?.orderId) throw new Error('缺少 orderId');
    return sim.releaseOrderHold(body.orderId, body.mode);
  },

  '/api/orders/split-demo': async (body) => sim.createSplitOrder(body || {}),

  '/api/b/confirm': async (body) => {
    if (!body.orderId) throw new Error('缺少 orderId');
    return sim.confirmByB(body.orderId, body.actor || 'B', body.taskId);
  },

  '/api/demo/fault': async (body) => sim.injectFault(body?.droneId),

  '/api/weather/meltdown': async (body) => sim.setWeatherMeltdown(!!body?.active, body?.reason),

  '/api/a/drone/create': async (body) => {
    const r = await sim.createDroneProfile(body || {}, { source: 'a_manual' });
    await writeAuditLog({
      query,
      actor: 'A岗运营',
      actionType: 'drone_create',
      targetId: r.droneId,
      summary: `A岗录入无人机与飞手 ${r.droneId}（进入待审核）`,
    });
    return r;
  },

  '/api/pilot/register': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    const payload = {
      ...(body || {}),
      pilotName: String(body?.pilotName || user.name || '').trim(),
      pilotPhone: String(body?.pilotPhone || user.phone || '').trim(),
    };
    const r = await sim.createDroneProfile(payload, { source: 'miniapp_pilot' });
    await writeAuditLog({
      query,
      actor: payload.pilotName || '飞手端',
      actionType: 'pilot_register',
      targetId: r.droneId,
      summary: `小程序飞手注册上报 ${r.droneId}（进入待审核）`,
      meta: { userId: user.id, phone: maskPhone(payload.pilotPhone) },
    });
    return r;
  },

  '/api/admin/farmer/judge': async (body) => judgeFarmerCert(body || {}),
  '/api/admin/auth/login': async (body, req, res) => loginAdminUser(query, body, res),
  '/api/admin/auth/logout': async (body, req, res) => logoutAdminUser(query, req, res),
  '/api/admin/auth/change-password': async (body, req) => {
    const { user } = await requireAdminAuth(query, req);
    return changeOwnAdminPassword(query, user, body);
  },
  '/api/admin/users/create': async (body) => createAdminUser(query, body),
  '/api/admin/users/update': async (body, req) => {
    const { user } = await requireAdminAuth(query, req, 'SUPER');
    return updateAdminUser(query, user, body);
  },
  '/api/admin/users/reset-password': async (body) => resetAdminUserPassword(query, body),

  '/api/miniapp/auth/send-code': async (body) => sendVerificationCode(body),
  '/api/miniapp/auth/register': async (body) => registerUser(query, body),
  '/api/miniapp/auth/login': async (body) => loginUser(query, body),
  '/api/miniapp/auth/reset-password': async (body) => resetPassword(query, body),
  '/api/miniapp/auth/logout': async (body, req) => logoutUser(query, req),
  '/api/miniapp/profile': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    return updateProfile(query, user, body);
  },
  '/api/miniapp/cert/apply': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    return applyCertification(query, user, body);
  },
  '/api/miniapp/plots/save': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    return savePlot(query, user, body);
  },
  '/api/miniapp/plots/delete': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    return deletePlot(query, user, body);
  },

  '/api/a/drone/save': async (body) => sim.updateProfile(body || {}),

  '/api/a/drone/judge': async (body) => sim.judgeProfile(
    body?.droneId, body?.decision, body?.reason, (tx, { decision, rejectReason }) => writeAuditLog({
      query: tx,
      required: true,
      actor: 'A岗运营',
      actionType: 'drone_judge',
      targetId: body.droneId,
      summary: `审核设备 ${body.droneId}：${decision === 'approved' ? '通过准入' : '驳回（' + rejectReason + '）'}`,
    })
  ),

  '/api/zones/toggle': async (body) => {
    const r = await sim.manageZone('toggle', body || {});
    await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `切换空域禁飞区 ${body?.id || ''} 状态` });
    return r;
  },
  '/api/zones/add': async (body) => {
    const r = await sim.manageZone('add', body || {});
    await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `新增空域禁飞区 ${r.zone?.name || ''}` });
    return r;
  },
  '/api/zones/update': async (body) => {
    const r = await sim.manageZone('update', body || {});
    await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `更新管控空域 ${r.zone?.id || ''} 为「${r.zone?.name || ''}」（半径 ${r.zone?.radiusM || ''}m）` });
    return r;
  },
  '/api/zones/remove': async (body) => {
    const r = await sim.manageZone('remove', body || {});
    await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `移除管控空域 ${r.removed?.name || body?.id || ''} (${body?.id || ''})` });
    return r;
  },

  // 还原基线参数（把示例值写回去），并记录一次
  '/api/cost/reset': async () => {
    const base = {
      purchase_price: 68000, amort_years: 5, battery_price: 5700, battery_count: 4,
      battery_cycles: 300, insurance_year: 1200, pilot_year: 20000, annual_trips: 42, revenue_trip: 260,
    };
    await query(
      `UPDATE cost_param SET purchase_price=?, amort_years=?, battery_price=?, battery_count=?,
       battery_cycles=?, insurance_year=?, pilot_year=?, annual_trips=?, revenue_trip=? ORDER BY id LIMIT 1`,
      [base.purchase_price, base.amort_years, base.battery_price, base.battery_count,
       base.battery_cycles, base.insurance_year, base.pilot_year, base.annual_trips, base.revenue_trip]
    );
    await sim.refreshDispatchCostModel();
    await writeAuditLog({ query, actor: 'A岗运营', actionType: 'cost_param_reset', targetId: 'cost_param', summary: '还原成本核算基线参数' });
    return { ok: true, param: base };
  },

  // ---- 农户端微信小程序下单、结算、取消 ----
  '/api/miniapp/order': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    if (user.cert_status !== 'approved') {
      const reason = user.cert_status === 'pending'
        ? '您的实名认证正在 A/D 岗审核中，审核通过后方可下单'
        : user.cert_status === 'rejected'
        ? '您的实名认证未通过，请重新提交审核后再下单'
        : '请先在「我的 → 实名与挂账认证」完成实名认证并通过审核后再下单';
      throw Object.assign(new Error(reason), { statusCode: 403 });
    }
    const ports = await query("SELECT id, name, lon, lat, role FROM vertiport WHERE role<>'standby' ORDER BY id");
    if (!ports.length) throw new Error('暂无可用起降点');
    const portMap = new Map(ports.map((p) => [p.id, p]));

    const serviceType = ['lift', 'spray', 'spread'].includes(body.serviceType) ? body.serviceType : 'lift';
    const priority = body.priority === 'urgent' ? 'urgent' : 'normal';
    const payMode = ['wechat', 'credit', 'unpaid'].includes(body.payMode) ? body.payMode : 'wechat';

    let fromPort = body.fromPort && portMap.has(body.fromPort) ? body.fromPort : 'P04';
    if (!portMap.has(fromPort)) fromPort = ports[0].id;
    let toPort = body.toPort && portMap.has(body.toPort) ? body.toPort : fromPort;

    if (serviceType === 'lift' && toPort === fromPort) {
      toPort = (ports.find((p) => p.id !== fromPort) || ports[0]).id;
    }

    const acreage = Math.max(0, Number(body.acreage || 0));
    const weightKg = serviceType === 'lift'
      ? Math.max(5, Math.min(95, Number(body.weightKg || 30)))
      : Math.max(10, Math.min(95, Math.round((acreage || 10) * (serviceType === 'spread' ? 4 : 2.5))));

    const pFrom = portMap.get(fromPort);
    const pTo = portMap.get(toPort);
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (Number(pTo.lat) - Number(pFrom.lat)) * rad;
    const dLon = (Number(pTo.lon) - Number(pFrom.lon)) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(Number(pFrom.lat) * rad) * Math.cos(Number(pTo.lat) * rad) * Math.sin(dLon / 2) ** 2;
    const km = (2 * R * Math.asin(Math.sqrt(a))) / 1000;

    let amount = 0;
    if (serviceType === 'lift') {
      amount = 80 + Math.max(0, weightKg - 5) * 5 + Math.max(0, km - 3) * 7;
    } else if (serviceType === 'spray') {
      amount = 30 + Math.max(3, acreage || 10) * 14;
    } else {
      amount = 25 + Math.max(3, acreage || 10) * 11 + Math.max(0, Number(body.fertilizerKg || 0)) * 0.4;
    }
    if (priority === 'urgent') amount += 25;
    amount = Math.round(amount);
    if (!Number.isFinite(weightKg) || !Number.isFinite(amount) || amount <= 0 || amount > 99999999.99) {
      throw Object.assign(new Error('订单计价参数无效'), { statusCode: 400 });
    }

    const extra = {
      source: 'miniapp',
      serviceType,
      acreage: serviceType === 'lift' ? 0 : Math.max(1, acreage || 10),
      crop: String(body.crop || '').slice(0, 32),
      material: String(body.material || '').slice(0, 40),
      plotName: String(body.plotName || pTo.name).slice(0, 48),
      ...bookingForNewOrder(body.schedule),
      userId: user.id,
      farmerName: String(user.name || body.farmerName || '彭城坝农户').slice(0, 24),
      farmerPhone: maskPhone(user.phone),
      remark: String(body.remark || '').slice(0, 100),
      payMode,
      paymentRequired: payMode === 'wechat',
      amount,
      km: Number(km.toFixed(2)),
    };

    const order = sim.addManualOrder({
      from_port: fromPort,
      to_port: toPort,
      weight_kg: weightKg,
      priority,
      extra,
      hold: payMode === 'wechat' ? true : undefined,
    });
    if (order._insertPromise) await order._insertPromise;

    const { _insertPromise, ...safeOrder } = order;
    return { ok: true, order: { ...safeOrder, ...extra, paymentStatus: 'unpaid', refundStatus: 'none', settlementStatus: 'not_due' } };
  },

  '/api/miniapp/order/pay': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    const orderId = String(body.orderId || '').trim();
    if (!orderId) throw Object.assign(new Error('缺少 orderId'), { statusCode: 400 });
    await assertOrderOwner(query, orderId, user);
    return createMiniappPayment(orderId);
  },

  '/api/miniapp/payment/confirm': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    const paymentId = String(body?.paymentId || '').trim();
    if (!/^PAY-[0-9a-f-]{36}$/i.test(paymentId)) throw Object.assign(new Error('支付单号无效'), { statusCode: 400 });
    await assertPaymentOwner(query, paymentId, user);
    const { memberIds, releasedIds, ...result } = await confirmMiniappPayment(query, paymentId);
    if (memberIds) sim.markPaymentSucceeded(memberIds, releasedIds);
    return result;
  },

  '/api/miniapp/order/cancel': async (body, req) => {
    const { user } = await requireAuthUser(query, req);
    const orderId = String(body.orderId || '').trim();
    if (!orderId) throw Object.assign(new Error('缺少 orderId'), { statusCode: 400 });
    await assertOrderOwner(query, orderId, user);
    return sim.cancelOrder(orderId, refundCancelledMiniappOrder);
  },
};

const sseClients = new Set();
const miniappSseClients = new Set();
let lastSseFrameAt = 0;

function writeSseFrame(res, frame) {
  if (res.destroyed || res.writableNeedDrain) return;
  res.write(frame, (error) => {
    if (!error) lastSseFrameAt = Date.now();
  });
}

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
  '/api/a/drone/create': ['A'],
  '/api/a/drone/save': ['A'],
  '/api/a/drone/judge': ['A'],
  '/api/b/confirm': ['B'],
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

const server = http.createServer(async (req, res) => {
  res._req = req;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;

  // ---- 写接口 ----
  if (req.method === 'POST') {
    const fn = posts[path];
    if (!fn) return json(res, 404, { error: 'not found', path });
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const permSpec = POST_ADMIN_PERMS[path];
        if (permSpec !== undefined) {
          await requireAdminAuth(query, req, permSpec);
        }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        json(res, 200, await fn(body, req, res));
      } catch (e) {
        const statusCode = e.statusCode ?? 500;
        if (statusCode >= 500) console.error('[api:post]', path, e.message);
        json(res, statusCode, { error: e.message, field: e.field, code: e.code });
      }
    });
    return;
  }

  // ---- 静态资源（同源统一托管） ----
  if (!path.startsWith('/api')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'method not allowed');
    }
    return serveStatic(req, res, path);
  }

  // ---- SSE 实时流 ----
  if (path === '/api/stream') {
    try {
      await requireAdminAuth(query, req, []);
    } catch (e) {
      return json(res, e.statusCode ?? 401, { error: e.message, code: e.code });
    }
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    writeSseFrame(res, `data: ${JSON.stringify(sim.snapshot())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (path === '/api/miniapp/stream') {
    const tok = url.searchParams.get('token') || '';
    const fakeReq = tok ? { headers: { authorization: `Bearer ${tok}` } } : req;
    const authUser = await resolveAuthUser(query, fakeReq).catch(() => null);
    if (!authUser) return json(res, 401, { error: '请先登录小程序账号', code: 'UNAUTHORIZED' });
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    writeSseFrame(res, `data: ${JSON.stringify({ ts: Date.now(), drones: sim.snapshot().drones })}\n\n`);
    miniappSseClients.add(res);
    req.on('close', () => miniappSseClients.delete(res));
    return;
  }

  // ---- 读接口 ----
  if (path.startsWith('/api/a/health/')) {
    try {
      await requireAdminAuth(query, req, ['A']);
    } catch (e) {
      return json(res, e.statusCode ?? 401, { error: e.message, code: e.code });
    }
    const droneId = decodeURIComponent(path.slice('/api/a/health/'.length));
    try {
      return json(res, 200, await getDroneHealthProfile({ query, simState: sim.state, droneId }));
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  const handler = routes[path];
  if (!handler) return json(res, 404, { error: 'not found', path });

  try {
    const permSpec = GET_ADMIN_PERMS[path];
    if (permSpec !== undefined) {
      await requireAdminAuth(query, req, permSpec);
    }
    const data = await handler(url, res, req);
    if (data !== undefined) json(res, 200, data);
  } catch (e) {
    const statusCode = e.statusCode ?? 500;
    if (statusCode >= 500) console.error('[api]', path, e.message);
    json(res, statusCode, { error: e.message, code: e.code });
  }
});

setInterval(() => {
  if (sseClients.size === 0 && miniappSseClients.size === 0) return;
  const snap = sim.snapshot();
  if (sseClients.size > 0) {
    const payload = `data: ${JSON.stringify(snap)}\n\n`;
    for (const c of sseClients) writeSseFrame(c, payload);
  }
  if (miniappSseClients.size > 0) {
    const miniPayload = `data: ${JSON.stringify({
      ts: snap.ts,
      drones: (snap.drones || []).map((d) => ({
        id: d.id,
        lon: d.lon,
        lat: d.lat,
        alt: d.alt,
        heading: d.heading,
        status: d.status,
        stage: d.stage,
        orderId: d.orderId,
        legTarget: d.legTarget,
        distToPickupM: d.distToPickupM,
        legDistM: d.legDistM,
        legEtaSec: d.legEtaSec,
        distToDestM: d.distToDestM,
        etaSec: d.etaSec,
        speedMps: d.speedMps,
      })),
    })}\n\n`;
    for (const c of miniappSseClients) writeSseFrame(c, miniPayload);
  }
}, 60);

(async () => {
  const v = await testConnection();
  console.log(`[api] MySQL ${v.v} 已连接`);

  await ensureAuditTable(query);
  await ensureSettlementMetadata(query);
  await ensureMiniappPaymentTables(query);
  await ensureMiniappUserTables(query);
  await ensureAdminAuthTables(query);
  await sim.start();

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[drone-twin] 统一服务已就绪: http://127.0.0.1:${PORT}`);
    console.log(`[drone-twin] 实时流 SSE:    http://127.0.0.1:${PORT}/api/stream`);
  });

  // 遥测只保留 3 天：启动清一次，之后每小时清一次
  const prune = async () => {
    try {
      const r = await query('DELETE FROM telemetry_1s WHERE ts < NOW() - INTERVAL 3 DAY');
      if (r.affectedRows) console.log(`[api] 清理过期遥测 ${r.affectedRows} 行`);
    } catch (e) {
      /* ignore */
    }
  };
  prune();
  setInterval(prune, 3600 * 1000);
})().catch((e) => {
  console.error('[api] 启动失败：', e);
  process.exit(1);
});




