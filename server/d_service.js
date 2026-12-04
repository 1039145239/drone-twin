const { randomUUID } = require('node:crypto');
const { calcCostModel } = require('./analytics');
const { transaction } = require('./db');
const { logger } = require('./lib/logger');
const { AppError } = require('./lib/errors');
const { getOrderGroup, summarizeFulfillment } = require('./order_fulfillment');
const {
  businessTime, dayKey, shiftDay, formatBusinessTime, getPortsMap, getBillingOrders, summarizeOrderPeriod, summarizeOrderMonth,
} = require('./order_reporting');

let auditTableEnsured = false;

const log = logger.child({ module: 'operations' });

function unavailableRows(err) {
  log.warn({ err }, 'optional operations query failed');
  return [];
}

async function ensureAuditTable(query) {
  if (auditTableEnsured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      ts DATETIME(3) NOT NULL,
      actor VARCHAR(32) NOT NULL DEFAULT '系统',
      action_type VARCHAR(48) NOT NULL,
      target_id VARCHAR(64) NULL,
      summary VARCHAR(255) NOT NULL,
      batch_id VARCHAR(64) NULL,
      meta JSON NULL,
      KEY idx_al_ts (ts),
      KEY idx_al_action (action_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  auditTableEnsured = true;
}

async function ensureSettlementMetadata(query) {
  await query(`
    CREATE TABLE IF NOT EXISTS settlement (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      ts DATETIME(3) NOT NULL,
      order_id VARCHAR(24) NOT NULL,
      weight_kg DECIMAL(6,2) NOT NULL,
      distance_km DECIMAL(6,2) NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      status ENUM('pending','settled') DEFAULT 'settled',
      actor VARCHAR(32) NULL,
      batch_id VARCHAR(64) NULL,
      UNIQUE KEY uk_order (order_id),
      KEY idx_ts (ts)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const columns = new Set((await query('SHOW COLUMNS FROM settlement')).map((row) => row.Field));
  const missing = [
    ['actor', 'VARCHAR(32) NULL'],
    ['batch_id', 'VARCHAR(64) NULL'],
  ].filter(([name]) => !columns.has(name));
  if (missing.length) await query(`ALTER TABLE settlement ${missing.map(([name, type]) => `ADD COLUMN ${name} ${type}`).join(', ')}`);

  // 历史流水只补取订单、时间可唯一对应的原审计。原审计缺项仍保留为空。
  await query(`
    UPDATE settlement s
    JOIN (
      SELECT receipt.id, MAX(a.actor) AS actor, MAX(a.batch_id) AS batch_id
      FROM settlement receipt
      JOIN audit_log a ON a.ts BETWEEN receipt.ts - INTERVAL 1 MINUTE AND receipt.ts + INTERVAL 1 MINUTE
        AND a.action_type IN ('settle_single','settle_batch')
        AND ((a.action_type = 'settle_single' AND a.target_id = receipt.order_id)
          OR JSON_CONTAINS(a.meta, JSON_QUOTE(receipt.order_id), '$.orderIds'))
        AND (a.action_type = 'settle_batch' OR a.meta->>'$.totalAmount' IS NULL
          OR CAST(a.meta->>'$.totalAmount' AS DECIMAL(10,2)) = receipt.amount)
      WHERE receipt.status = 'settled'
        AND (receipt.actor IS NULL OR receipt.batch_id IS NULL)
      GROUP BY receipt.id
      HAVING COUNT(*) = 1
    ) linked ON linked.id = s.id
    SET s.actor = COALESCE(s.actor, linked.actor), s.batch_id = COALESCE(s.batch_id, linked.batch_id)
    WHERE (s.actor IS NULL OR s.actor = linked.actor) AND (s.batch_id IS NULL OR s.batch_id = linked.batch_id)
  `);
}

function settlementText(value, fallback, maxLength, label) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    throw Object.assign(new Error(`${label}应为不超过 ${maxLength} 字的文本`), { statusCode: 400 });
  }
  return value.trim() || fallback;
}

function newSettlementBatchId() {
  return `BAT-${randomUUID()}`;
}

async function writeAuditLog({ query, actor = '系统', actionType, targetId = null, summary, batchId = null, meta = null, required = false }) {
  try {
    await ensureAuditTable(query);
    await query(
      'INSERT INTO audit_log (ts, actor, action_type, target_id, summary, batch_id, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [new Date(), String(actor || '系统').slice(0, 32), String(actionType).slice(0, 48), targetId ? String(targetId).slice(0, 64) : null, String(summary || '').slice(0, 255), batchId ? String(batchId).slice(0, 64) : null, meta ? JSON.stringify(meta) : null]
    );
  } catch (e) {
    if (required) throw e;
    log.warn({ err: e, actionType }, 'audit entry write failed');
  }
}

// 结算核销、线上实收、退款各保留原流水。未成功支付的交易没有资金流水。
const cashFlowSql = `
  SELECT CAST(id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_ai_ci AS id,
         ts, order_id, weight_kg, distance_km, amount, status, actor, batch_id,
         'settlement' AS flow_type FROM settlement WHERE status='settled'
  UNION ALL
  SELECT id, succeeded_at, order_id, NULL, NULL, amount, 'settled', '小程序农户', id, 'payment'
    FROM miniapp_payment WHERE status='succeeded'
  UNION ALL
  SELECT id, succeeded_at, order_id, NULL, NULL, -amount, 'settled', '系统模拟退款', id, 'refund'
    FROM miniapp_refund WHERE status='succeeded'
`;
const cashFlowLabels = { settlement: '结算核销', payment: '支付收款', refund: '退款' };

function cashFlowId(row) {
  return row.flow_type === 'settlement' && Number.isSafeInteger(Number(row.id)) ? Number(row.id) : row.id;
}

function cashFlowStatus(row, ordersByMember) {
  const order = ordersByMember.get(row.order_id);
  if (row.flow_type === 'refund') return '退款成功';
  if (order?.refundAmount > 0 && order.allCancelled) return '原收款已退款';
  if (order && !order.receiptRecognized) return order.cancelledCount ? '已收待核对' : '预收待履约';
  return row.flow_type === 'payment' ? '支付成功' : row.status;
}

function billingByMember(orders) {
  return new Map(orders.flatMap((order) => order.members.map((member) => [member.id, order])));
}
async function getPendingSettlementOrders(query, limit = 300) {
  const orders = await getBillingOrders(query, await getPortsMap(query));
  return orders.filter((order) => order.status === 'delivered' && !order.settledAt).slice(0, limit)
    .map(({ id, priority, from_port, to_port, weight_kg, status, extra, created_at, sortieCount }) => ({
      id, priority, from_port, to_port, weight_kg, status, extra, created_at, sortieCount,
    }));
}

async function getOrderReport(query) {
  const orders = await getBillingOrders(query, await getPortsMap(query));
  const today = dayKey(new Date());
  const countsByPort = new Map();
  for (const order of orders.filter((order) => !order.allCancelled)) {
    countsByPort.set(order.from_port, (countsByPort.get(order.from_port) ?? 0) + 1);
  }
  return {
    summary: {
      orders_today: summarizeOrderPeriod(orders, today, today).orders,
      delivered_all: orders.filter((order) => order.status === 'delivered').length,
      settled_count: orders.filter((order) => order.settledAt).length,
      settled_amount: Number(orders.reduce((sum, order) => sum + order.received, 0).toFixed(2)),
    },
    byPort: [...countsByPort].map(([from_port, n]) => ({ from_port, n })).sort((a, b) => b.n - a.n).slice(0, 5),
  };
}

async function getD1Overview({ query, simState }) {
  await ensureAuditTable(query);
  const [pRow] = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
  const costModel = calcCostModel(pRow);
  const portMap = await getPortsMap(query);

  const todayStr = dayKey(new Date());

  const allOrders = await getBillingOrders(query, portMap);
  const orders = allOrders.filter((order) => order.status !== 'cancelled');
  const today = summarizeOrderPeriod(allOrders, todayStr, todayStr);
  const month = summarizeOrderMonth(allOrders, todayStr);
  const events = await query(
    'SELECT id, ts, drone_id, kind, severity, payload FROM event_log ORDER BY ts DESC LIMIT 40'
  ).catch(unavailableRows);
  const activeTasks = await query(
    "SELECT t.order_id FROM task t JOIN drone d ON d.current_task_id=t.id WHERE t.status IN ('assigned','takeoff','enroute')"
  ).catch(unavailableRows);

  const activeOrderSet = new Set(activeTasks.map((t) => t.order_id));

  let funnelCreated = 0;
  let funnelDispatched = 0;
  let funnelInflight = 0;
  let funnelDelivered = 0;
  let funnelSettled = 0;

  const hourly = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: `${String(h).padStart(2, '0')}:00`,
    orders: 0,
    delivered: 0,
  }));

  const routeAgg = new Map();
  const pendingQueue = [];
  const structBuckets = { low: { label: '< ¥150', count: 0, amount: 0 }, mid: { label: '¥150 ~ ¥300', count: 0, amount: 0 }, high: { label: '> ¥300', count: 0, amount: 0 } };

  for (const o of orders) {
    const created = businessTime(o.created_at);
    const delivered = businessTime(o.deliveredAt);
    const settled = !!o.settledAt;
    const hasActiveTask = o.members.some((member) => activeOrderSet.has(member.id));

    funnelCreated++;
    if (o.status !== 'pending' || hasActiveTask) funnelDispatched++;
    if (o.inFlight || hasActiveTask) funnelInflight++;
    if (o.status === 'delivered') funnelDelivered++;
    if (settled) funnelSettled++;

    if (created.day === todayStr) hourly[created.hour].orders++;
    if (delivered.day === todayStr) hourly[delivered.hour].delivered++;

    const rKey = `${o.from_port}→${o.to_port}`;
    if (!routeAgg.has(rKey)) {
      routeAgg.set(rKey, {
        route: o.route,
        fromPort: o.from_port,
        toPort: o.to_port,
        orders: 0,
        delivered: 0,
        settledAmount: 0,
      });
    }
    const rObj = routeAgg.get(rKey);
    rObj.orders++;
    if (o.status === 'delivered') rObj.delivered++;
    rObj.settledAmount += o.received;

    if (o.status === 'delivered' && !settled) {
      pendingQueue.push({
        id: o.id,
        fromPort: o.from_port,
        toPort: o.to_port,
        route: o.route,
        weightKg: Number(o.weight_kg || 0),
        km: o.km,
        amount: o.amount,
        createdAt: o.created_at,
        payMode: o.payMode,
        source: o.source,
        sortieCount: o.sortieCount,
      });
      const b = o.amount < 150 ? structBuckets.low : o.amount <= 300 ? structBuckets.mid : structBuckets.high;
      b.count++;
      b.amount += o.amount;
    }
  }

  const totalPendingAmount = pendingQueue.reduce((s, x) => s + x.amount, 0);
  const totalSettledAmountAll = allOrders.reduce((sum, order) => sum + order.received, 0);

  const billable = orders.filter((order) => order.allDelivered);
  const avgTicketPrice = billable.length
    ? Number((billable.reduce((sum, order) => sum + order.received + order.amount, 0) / billable.length).toFixed(1))
    : costModel.revenueTrip;
  const perTripCost = costModel.perTripCost;
  const sortiesPerTicket = billable.length
    ? billable.reduce((sum, order) => sum + order.sortieCount, 0) / billable.length : 1;
  const perTripProfit = Number((avgTicketPrice - sortiesPerTicket * perTripCost).toFixed(1));

  const totalDrones = simState.drones.size || 12;
  const busyDrones = [...simState.drones.values()].filter((d) => d.phase !== 'idle').length;
  const fleetUtilizationPct = Math.round((busyDrones / totalDrones) * 100);

  const topRoutes = [...routeAgg.values()]
    .sort((a, b) => b.orders - a.orders || b.settledAmount - a.settledAmount)
    .slice(0, 5)
    .map((x) => ({ ...x, settledAmount: Number(x.settledAmount.toFixed(2)) }));

  const totalSettleBase = funnelSettled + pendingQueue.length;
  const settleRatePct = totalSettleBase > 0 ? Math.round((funnelSettled / totalSettleBase) * 100) : 100;

  const recentAlerts = [];
  for (const a of (simState.alerts || []).slice(0, 6)) {
    recentAlerts.push({ ts: a.ts, level: a.level || 'warn', kind: a.kind || 'alert', title: a.title, detail: a.detail || '' });
  }
  for (const e of events.filter((ev) => Number(ev.severity || 1) >= 2).slice(0, 8)) {
    recentAlerts.push({
      ts: new Date(e.ts).getTime(),
      level: Number(e.severity) >= 3 ? 'bad' : 'warn',
      kind: e.kind,
      title: `${e.drone_id || '系统'} · ${e.kind}`,
      detail: e.payload ? String(e.payload).slice(0, 80) : '',
    });
  }

  let conclusion = '当前系统处于干净基线状态（0 历史积压），等待小程序或 D 岗直播来单实时推进。';
  if (today.orders || today.delivered || pendingQueue.length || recentAlerts.length) {
    conclusion = `今日接单 ${today.orders} 笔，今日送达 ${today.delivered} 笔，待核销回单 ${pendingQueue.length} 笔（待结 ¥${totalPendingAmount.toFixed(0)}），当前告警 ${recentAlerts.length} 条。`;
  }

  return {
    level1: {
      ordersToday: today.orders,
      deliveredToday: today.delivered,
      onTimeRate: today.onTimeRate,
      onTimeSamples: today.onTimeSamples,
      undatedDelivered: today.undatedDelivered,
      pendingSettleCount: pendingQueue.length,
      pendingSettleAmount: Number(totalPendingAmount.toFixed(2)),
    },
    level2: {
      monthOrders: month.orders,
      monthDelivered: month.delivered,
      monthSettledAmount: month.settledRevenue,
      monthCashReceived: month.cashReceived,
      monthReceivable: month.receivable,
      monthPendingAmount: month.pendingAmount,
      avgTicketPrice,
      perTripCost,
      perTripProfit,
      fleetUtilizationPct,
      totalSettledAmountAll: Number(totalSettledAmountAll.toFixed(2)),
      totalSettledCountAll: funnelSettled,
    },
    funnel: [
      { key: 'created', label: '下单', count: funnelCreated },
      { key: 'dispatched', label: '派单', count: funnelDispatched },
      { key: 'inflight', label: '在飞', count: funnelInflight },
      { key: 'delivered', label: '送达', count: funnelDelivered },
      { key: 'settled', label: '已结算', count: funnelSettled },
    ],
    hourly,
    topRoutes,
    settlementProgress: {
      settledCount: funnelSettled,
      pendingCount: pendingQueue.length,
      settledAmount: Number(totalSettledAmountAll.toFixed(2)),
      pendingAmount: Number(totalPendingAmount.toFixed(2)),
      ratePct: settleRatePct,
    },
    pendingStructure: Object.values(structBuckets).map((b) => ({ ...b, amount: Number(b.amount.toFixed(2)) })),
    alerts: recentAlerts.slice(0, 8),
    pendingQueue: pendingQueue.slice(0, 12),
    conclusion,
  };
}

async function getD2Workbench({ query, filter = 'all' }) {
  await ensureAuditTable(query);
  const portMap = await getPortsMap(query);
  const todayStr = dayKey(new Date());

  const orders = await getBillingOrders(query, portMap);
  const pendingRows = orders.filter((order) => order.status === 'delivered' && !order.settledAt);

  const recentAlertOrders = new Set(
    (
      await query(
        "SELECT DISTINCT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.orderId')) AS oid FROM event_log WHERE severity >= 2 AND ts >= NOW() - INTERVAL 7 DAY"
      ).catch(unavailableRows)
    )
      .map((r) => r.oid)
      .filter(Boolean)
  );

  const enrichedAll = pendingRows.map((o) => {
    const isHeavy = Number(o.weight_kg) > 50;
    const isAlert = o.priority === 'urgent' || o.members.some((member) => recentAlertOrders.has(member.id));
    const isToday = dayKey(o.created_at) === todayStr;
    return {
      id: o.id,
      priority: o.priority,
      fromPort: o.from_port,
      toPort: o.to_port,
      route: o.route,
      weightKg: Number(o.weight_kg),
      km: o.km,
      serviceType: o.serviceType,
      baseFee: o.baseFee,
      weightFee: o.weightFee,
      distFee: o.distFee,
      urgentFee: o.urgentFee,
      amount: o.amount,
      quote: o.quote,
      received: o.received,
      formulaText: o.formulaText,
      payMode: o.payMode,
      source: o.source,
      sortieCount: o.sortieCount,
      isHeavy,
      isAlert,
      isToday,
      createdAt: o.created_at,
    };
  });

  const filtered = enrichedAll.filter((x) => {
    if (filter === 'heavy') return x.isHeavy;
    if (filter === 'alert') return x.isAlert;
    if (filter === 'today') return x.isToday;
    return true;
  });

  const today = summarizeOrderPeriod(orders, todayStr, todayStr);
  const ordersByMember = billingByMember(orders);
  const partialOrders = orders.filter((order) => order.partiallyCancelled).map((order) => ({
    id: order.id, route: order.route, sortieCount: order.sortieCount,
    deliveredCount: order.deliveredCount, cancelledCount: order.cancelledCount, received: order.received,
  }));

  const recentSettlements = await query(`
    SELECT s.id, s.ts, s.order_id, s.weight_kg, s.distance_km, s.amount, s.status, s.actor, s.batch_id, s.flow_type,
           o.from_port, o.to_port, o.extra
    FROM (${cashFlowSql}) s
    LEFT JOIN delivery_order o ON o.id = s.order_id
    WHERE s.status='settled'
    ORDER BY s.ts DESC, s.id DESC
    LIMIT 30
  `);

  return {
    filter,
    pendingTotalCount: enrichedAll.length,
    pendingTotalAmount: Number(enrichedAll.reduce((s, x) => s + x.amount, 0).toFixed(2)),
    todaySettledCount: today.settledCount,
    todaySettledAmount: today.settledRevenue,
    todayCashReceived: today.cashReceived,
    todayRefundedAmount: today.refundedAmount,
    items: filtered.slice(0, 300),
    partialOrders,
    recentSettlements: recentSettlements.map((r) => {
      const pF = portMap.get(r.from_port);
      const pT = portMap.get(r.to_port);
      const order = ordersByMember.get(r.order_id);
      return {
        id: cashFlowId(r),
        ts: r.ts,
        orderId: r.order_id,
        route: r.from_port ? `${pF?.name || r.from_port} → ${pT?.name || r.to_port}` : r.order_id,
        weightKg: Number(r.weight_kg ?? order?.kg ?? 0),
        km: Number(r.distance_km ?? order?.km ?? 0),
        amount: Number(r.amount),
        status: r.status,
        flowType: r.flow_type,
        flowLabel: cashFlowLabels[r.flow_type],
        statusLabel: cashFlowStatus(r, ordersByMember),
        actor: r.actor,
        batchId: r.batch_id,
      };
    }),
    pricingRule: {
      formula: '基础价 ¥80 + max(0, 重量kg - 5) × 5 + max(0, 航程km - 3) × 7',
      notes: '超 5kg 部分按 ¥5/kg 阶梯计费，超 3km 航程按 ¥7/km 补差；打药/撒肥按作业亩数阶梯核价；挂账订单经 D 岗核销即刻入账 settlement 与 audit_log。',
    },
  };
}

async function lockBillingOrders(query, orderIds) {
  // 小程序与 D 岗均先锁主单，避免同时付款与核销同一笔费用。
  const ids = [...new Set(orderIds.flatMap((id) => [id.split('-')[0], id]))];
  const placeholders = ids.map(() => '?').join(',');
  await query(`SELECT id FROM delivery_order WHERE id IN (${placeholders}) ORDER BY id FOR UPDATE`, ids);
}

async function settleOrdersBatch({ query, orderIds = [], actor = 'D岗财务', batchId = null }) {
  const cleanIds = [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!cleanIds.length) throw new AppError('请选择至少一笔待结算订单');
  const operator = settlementText(actor, 'D岗财务', 32, '操作人');
  const batch = settlementText(batchId, null, 64, '批次号') || newSettlementBatchId();

  await ensureAuditTable(query);
  const portMap = await getPortsMap(query);
  const groups = await getBillingOrders(query, portMap, cleanIds);
  if (!groups.length) throw new AppError('未找到对应订单', 404);
  const memberIds = groups.flatMap((order) => order.members.map((member) => member.id));
  return transaction(async (tx) => {
    await lockBillingOrders(tx, memberIds);
    const orders = await getBillingOrders(tx, portMap, cleanIds);
    return writeSettlementBatch({ query: tx, orders, actor: operator, batchId: batch });
  });
}

async function writeSettlementBatch({ query, orders, actor, batchId }) {
  if (!orders.length) throw new AppError('未找到对应订单', 404);
  const alreadySettled = orders.find((order) => order.settledAt);
  if (alreadySettled) throw Object.assign(new Error(`订单 ${alreadySettled.id} 已结清，请刷新待回单列表`), { statusCode: 409 });
  const undelivered = orders.find((order) => order.status !== 'delivered');
  if (undelivered) {
    const reason = undelivered.cancelledCount ? '含已取消架次' : '尚未全部送达';
    throw Object.assign(new Error(`订单 ${undelivered.id} ${reason}，暂不能核销`), { statusCode: 409 });
  }

  const ts = new Date();
  const settledItems = [];
  let totalAmount = 0;

  for (const o of orders) {
    const receiptOrder = o.members.find((member) => !member.receipt_at && member.status !== 'cancelled') ?? o.members[0];
    const receiptAmount = Number(receiptOrder.received_amount ?? 0) + o.amount;
    await query(
      `INSERT INTO settlement (ts, order_id, weight_kg, distance_km, amount, status, actor, batch_id)
       VALUES (?, ?, ?, ?, ?, 'settled', ?, ?)
       ON DUPLICATE KEY UPDATE amount = VALUES(amount), distance_km = VALUES(distance_km),
         status = 'settled', ts = VALUES(ts), actor = VALUES(actor), batch_id = VALUES(batch_id)`,
      [ts, receiptOrder.id, o.kg, o.km.toFixed(2), receiptAmount.toFixed(2), actor, batchId]
    );
    if (o.source === 'miniapp') {
      await query("UPDATE miniapp_payment SET status='cancelled' WHERE order_id=? AND status='pending'", [o.id]);
    } else if (o.payMode === 'credit' || o.payMode === 'unpaid') {
      await query("UPDATE delivery_order SET extra=JSON_SET(COALESCE(extra, JSON_OBJECT()), '$.payMode', 'paid') WHERE id=?", [o.id]);
    }
    totalAmount += o.amount;
    settledItems.push({ orderId: o.id, kg: o.kg, km: o.km, amount: o.amount, route: o.route });
  }

  totalAmount = Number(totalAmount.toFixed(2));
  await writeAuditLog({
    query,
    required: true,
    actor,
    actionType: settledItems.length > 1 ? 'settle_batch' : 'settle_single',
    targetId: settledItems.length === 1 ? settledItems[0].orderId : batchId,
    batchId,
    summary: `${settledItems.length > 1 ? '批量' : '单笔'}核销结算 ${settledItems.length} 笔，合计 ¥${totalAmount.toFixed(2)}`,
    meta: { count: settledItems.length, totalAmount, orderIds: settledItems.map((x) => x.orderId) },
  });

  return { ok: true, actor, batchId, count: settledItems.length, totalAmount, items: settledItems };
}

async function getD3Reconcile({ query, simState }) {
  await ensureAuditTable(query);
  const [pRow] = await query('SELECT * FROM cost_param ORDER BY id LIMIT 1');
  const costModel = calcCostModel(pRow);
  const portMap = await getPortsMap(query);

  const allOrders = await getBillingOrders(query, portMap);
  const today = dayKey(new Date());
  const month = summarizeOrderMonth(allOrders, today);
  const events = await query(
    `SELECT CASE
        WHEN kind = 'confirm_timeout' THEN 'confirm_timeout'
        WHEN kind IN ('eta_delay','delivery_timeout') THEN 'delivery_timeout'
        WHEN INSTR(kind,'abort') OR INSTR(kind,'redispatch') THEN 'abort'
        WHEN INSTR(kind,'low_bat') THEN 'low_battery'
        WHEN INSTR(kind,'conflict') THEN 'conflict'
        WHEN INSTR(kind,'damage') OR INSTR(kind,'loss') OR INSTR(kind,'fault') THEN 'damage'
      END AS category, COUNT(*) AS total
      FROM event_log WHERE ts >= ? AND ts < ?
      GROUP BY category`,
    [new Date(today + 'T00:00:00+08:00'), new Date(shiftDay(today, 1) + 'T00:00:00+08:00')]
  );
  const anomalyCounts = new Map(events.map(({ category, total }) => [category, Number(total)]));
  const auditLogs = await query(
    'SELECT id, ts, actor, action_type, target_id, summary, batch_id FROM audit_log ORDER BY ts DESC LIMIT 30'
  ).catch(unavailableRows);
  const exportHistory = await query(
    "SELECT id, ts, actor, action_type, target_id, summary, batch_id FROM audit_log WHERE action_type='export_report' ORDER BY ts DESC LIMIT 12"
  ).catch(unavailableRows);

  const routeMap = new Map();
  for (const o of allOrders) {
    const rKey = `${o.from_port}→${o.to_port}`;
    if (!routeMap.has(rKey)) routeMap.set(rKey, []);
    routeMap.get(rKey).push(o);
  }

  const avgTicketPrice = month.billableCount
    ? Number((month.receivable / month.billableCount).toFixed(1)) : costModel.revenueTrip;
  const perTripCost = costModel.perTripCost;
  const sortiesPerTicket = month.billableCount ? month.billableSorties / month.billableCount : 1;
  const perTripProfit = Number((avgTicketPrice - sortiesPerTicket * perTripCost).toFixed(1));
  const totalDrones = simState.drones.size || 12;
  const busyDrones = [...simState.drones.values()].filter((d) => d.phase !== 'idle').length;
  const utilizationPct = Math.round((busyDrones / totalDrones) * 100);

  // 近 7 日三线真实趋势
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const date = shiftDay(today, -i);
    const { orders, delivered, settledCount } = summarizeOrderPeriod(allOrders, date, date);
    const [, m, d] = date.split('-');
    days.push({ date, label: `${Number(m)}/${Number(d)}`, orders, delivered, settled: settledCount });
  }

  const routeDaily = [...routeMap.values()]
    .map((ordersOnRoute) => {
      const r = summarizeOrderPeriod(ordersOnRoute, today, today);
      return {
        route: ordersOnRoute[0].route, orders: r.orders, delivered: r.delivered, settledCount: r.settledCount,
        settledAmount: r.settledRevenue, onTimeRate: r.onTimeRate, onTimeSamples: r.onTimeSamples,
      };
    })
    .filter((r) => r.orders || r.delivered || r.settledCount || r.settledAmount)
    .sort((a, b) => b.orders - a.orders);

  return {
    reconcile: {
      orders: month.orders,
      settledRevenue: month.settledRevenue,
      cashReceived: month.cashReceived,
      grossReceived: month.grossReceived,
      refundedAmount: month.refundedAmount,
      totalReceivable: month.receivable,
      pendingGap: month.pendingAmount,
      unfulfilledReceipts: month.unfulfilledReceipts,
      avgTicketPrice,
      perTripCost,
      perTripProfit,
      breakeven: costModel.breakeven,
      utilizationPct,
    },
    anomalyBreakdown: [
      { key: 'confirm_timeout', label: '接单超时', color: '#ffb020' },
      { key: 'delivery_timeout', label: '送达超时', color: '#f97316' },
      { key: 'abort', label: '弃单/应急改派', color: '#ff7a45' },
      { key: 'low_battery', label: '低电告警返航', color: '#facc15' },
      { key: 'conflict', label: '空中路径冲突', color: '#ff4d5e' },
      { key: 'damage', label: '故障/损毁处置', color: '#c084fc' },
    ].map((item) => ({ ...item, count: anomalyCounts.get(item.key) ?? 0 })),
    trend7d: days,
    routeDaily,
    auditLogs,
    exportHistory,
  };
}

function escapeCsvCell(value) {
  let cell = value == null ? '' : String(value);
  // MySQL returns DECIMAL values as strings. Keep signed numeric literals numeric in CSV.
  if (/^[\t\r\n]|^[\s\u200B]*[=+\-@＝＋－＠]/u.test(cell) && !/^[+-]?\d+(?:\.\d+)?$/.test(cell)) {
    cell = "'" + cell;
  }
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

async function queryExportReport({ query, type = 'daily', from = '', to = '' }) {
  const MAX_EXPORT = 2000;
  const where = [];
  const params = [];

  if (type === 'settlement') {
    if (from) { where.push('s.ts >= ?'); params.push(new Date(from + 'T00:00:00+08:00')); }
    if (to) { where.push('s.ts < ?'); params.push(new Date(shiftDay(to, 1) + 'T00:00:00+08:00')); }
    const wSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [cntRow] = await query(`SELECT COUNT(*) AS n FROM (${cashFlowSql}) s ${wSql}`, params);
    const totalRows = Number(cntRow?.n || 0);
    const rows = await query(
      `SELECT s.id, s.ts, s.order_id, o.from_port, o.to_port, s.weight_kg, s.distance_km, s.amount, s.status, s.actor, s.batch_id, s.flow_type
       FROM (${cashFlowSql}) s LEFT JOIN delivery_order o ON o.id = s.order_id
       ${wSql} ORDER BY s.ts DESC, s.id DESC LIMIT ${MAX_EXPORT}`,
      params
    );
    const groups = rows.length ? await getBillingOrders(query, await getPortsMap(query), rows.map((row) => row.order_id)) : [];
    const ordersByMember = billingByMember(groups);
    const capped = totalRows > MAX_EXPORT;
    return {
      type: 'settlement',
      totalRows,
      exportedRows: rows.length,
      capped,
      notice: capped ? `共 ${totalRows} 行，已导出前 ${MAX_EXPORT} 行` : `共 ${rows.length} 行全量数据`,
      headers: ['流水号', '入账时间', '订单号', '起点', '终点', '重量(kg)', '距离(km)', '收支金额(元)', '状态', '操作人', '批次号', '资金类型'],
      rows: rows.map((r) => [
        cashFlowId(r),
        formatBusinessTime(r.ts),
        r.order_id,
        r.from_port || '',
        r.to_port || '',
        r.weight_kg ?? ordersByMember.get(r.order_id)?.kg ?? '',
        r.distance_km ?? ordersByMember.get(r.order_id)?.km ?? '',
        r.amount,
        cashFlowStatus(r, ordersByMember),
        r.actor ?? '',
        r.batch_id ?? '',
        cashFlowLabels[r.flow_type],
      ]),
    };
  }

  const orders = await getBillingOrders(query, await getPortsMap(query));
  const matching = orders.filter((order) => {
    const day = dayKey(order.created_at);
    return (!from || day >= from) && (!to || day <= to);
  });
  const totalRows = matching.length;
  const rows = matching.slice(0, MAX_EXPORT);
  const capped = totalRows > MAX_EXPORT;
  return {
    type: 'daily',
    totalRows,
    exportedRows: rows.length,
    capped,
    notice: capped ? `共 ${totalRows} 行，已导出前 ${MAX_EXPORT} 行` : `共 ${rows.length} 行全量数据`,
    headers: ['订单号', '下单时间', '起点', '终点', '重量(kg)', '订单状态', '距离(km)', '结算金额(元)', '结算时间', '执行架次', '已送达架次', '已取消架次', '预收待核对(元)', '整单实际送达时间', '准时情况'],
    rows: rows.map((r) => [
      r.id,
      formatBusinessTime(r.created_at),
      r.from_port,
      r.to_port,
      r.weight_kg,
      r.status,
      r.km,
      r.receiptRecognized ? r.received || '' : '',
      formatBusinessTime(r.settledAt),
      r.sortieCount,
      r.deliveredCount,
      r.cancelledCount,
      r.receiptRecognized ? '' : r.received || '',
      formatBusinessTime(r.deliveredAt),
      r.allDelivered ? r.onTime == null ? '缺少时间记录' : r.onTime ? '准时' : '超时' : '',
    ]),
  };
}

module.exports = {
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
  escapeCsvCell,
};
