const { query } = require('../db');
const sim = require('../sim');
const { normalizeBooking } = require('../dispatch_policy');
const { calcCostModel, getFullAnalytics } = require('../analytics');
const {
  writeAuditLog,
  getD1Overview,
  getD2Workbench,
  getPendingSettlementOrders,
  getOrderReport,
  settleOrdersBatch,
  getD3Reconcile,
  queryExportReport,
} = require('../d_service');
const { corsHeaders } = require('../middleware/http_utils');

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

const getRoutes = {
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

  // 待回单（已送达但未结算）
  '/api/settle/pending': async () => {
    return { orders: await getPendingSettlementOrders(query, 20) };
  },

  // 今日报表
  '/api/report': async () => getOrderReport(query),

  // 报表导出（CSV，带 BOM，Excel 直接打开不乱码）
  '/api/report/export': async (url, res) => handleExportRequest(url, res, 'daily'),

  // D 岗三屏接口（D1 / D2 / D3 / 导出预览与下载）
  '/api/d/d1-overview': async () => getD1Overview({ query, simState: sim.state }),
  '/api/d/d2-workbench': async (url) => getD2Workbench({ query, filter: url?.searchParams?.get('filter') || 'all' }),
  '/api/d/d3-reconcile': async () => getD3Reconcile({ query, simState: sim.state }),
  '/api/d/export': async (url, res) => handleExportRequest(url, res, 'daily'),

  '/api/a/analytics': async (url) => {
    const overrides = {};
    if (url?.searchParams?.has('batteryDeltaPct')) overrides.batteryDeltaPct = Number(url.searchParams.get('batteryDeltaPct'));
    if (url?.searchParams?.has('dailySorties')) overrides.dailySorties = Number(url.searchParams.get('dailySorties'));
    if (url?.searchParams?.has('unitPrice')) overrides.unitPrice = Number(url.searchParams.get('unitPrice'));
    return getFullAnalytics({ query, simState: sim.state, overrides });
  },
};

const postRoutes = {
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
};

module.exports = { getRoutes, postRoutes, bookingForNewOrder };
