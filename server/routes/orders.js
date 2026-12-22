const orderNumbers = require('../order_numbers');
const { query, transaction } = require('../db');
const { randomUUID } = require('node:crypto');
const sim = require('../sim');
const { AppError } = require('../lib/errors');
const { requireOrderPool, pendingDispatchStage, nextOrderId, addPoolOrders } = require('../sim/state');
const {
  computeMergeSuggestions,
  ignoreMergeSuggestion,
  executeMergedDispatch,
} = require('../sim/merge_engine');
const { normalizeBooking } = require('../dispatch_policy');
const { readReport, invalidateReports } = require('../lib/report_cache');
const { currentTaskJoinSql, parseOrderExtra } = require('../order_fulfillment');
const { refundCancelledMiniappOrder } = require('../miniapp_payments');
const { calcCostModel, getFullAnalytics } = require('../analytics');
const { getFarmerProfitSummary } = require('../miniapp_credit');
const { loadModelCostMap, calcDroneDynamicCost, resolveModelCostParam } = require('../model_costs');
const {
  writeAuditLog,
  getD1Overview,
  getD2Workbench,
  getPendingSettlementOrders,
  getOrderReport,
  settleOrdersBatch,
  getD3Reconcile,
  queryExportReport,
  escapeCsvCell,
} = require('../d_service');
async function handleExportRequest({ type: category, from = '', to = '', preview }, reply) {
  const type = category || 'daily';
  const result = await queryExportReport({ query, type, from, to });
  if (preview === '1') return result;

  const lines = [result.headers.map(escapeCsvCell).join(',')];
  for (const row of result.rows) lines.push(row.map(escapeCsvCell).join(','));
  if (result.capped) lines.push(escapeCsvCell(result.notice));
  const csv = '\uFEFF' + lines.join('\r\n');
  const filename = `pengchengba-${type}-${new Date().toISOString().slice(0, 10)}.csv`;

  await writeAuditLog({
    query,
    actor: 'B岗运营',
    actionType: 'export_report',
    targetId: type,
    summary: `导出${type === 'settlement' ? '结算流水' : type === 'archive' ? '订单留痕归档' : '运营日报'} CSV（${result.notice}）`,
    meta: { type, from, to, totalRows: result.totalRows, exportedRows: result.exportedRows, capped: result.capped },
  });

  return reply.type('text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="${filename}"`).send(csv);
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
  '/api/operations': require('../operations').latest,
  '/api/a/cost-reviews': require('../cost_review').listReviews,
  '/api/a/order-rate': require('../operations').orderRate,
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

  '/api/orders': async ({ status, limit: requestedLimit = 50 }) => {
    const limit = Math.min(requestedLimit, 200);
    const baseSql = `
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.deadline, o.status, o.extra, o.created_at,
             o.confirm_status, o.dispatch_hold, o.dispatch_mode,
             vp1.name AS from_name, vp2.name AS to_name,
             t.drone_id, t.status AS task_status
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      ${currentTaskJoinSql}
    `;
    const rows = status
      ? await query(
          `${baseSql} WHERE o.status = ? ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit}`,
          [status]
        )
      : await query(
          `${baseSql} ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit}`
        );

    const memMap = new Map(sim.state.orders.map((m) => [m.id, m]));
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const extra = parseOrderExtra(r.extra);
      const mem = memMap.get(r.id);
      const effStatus = r.status === 'cancelled' ? r.status : (mem?.status ?? r.status);
      const confirmStatus = mem?.confirmStatus ?? r.confirm_status ?? (effStatus === 'pending' ? 'unconfirmed' : 'confirmed');
      const maxPayloadCap = Math.max(
        30,
        ...[...sim.state.profiles.values()]
          .filter((p) => p.reviewStatus === 'approved')
          .map((p) => Number(p.maxPayloadKg) || 30)
      );
      const needsSplitConfirm = effStatus === 'pending' && !extra?.splitGroupId && Number(r.weight_kg || 0) > maxPayloadCap;
      const suggestedBatches = needsSplitConfirm ? Math.max(2, Math.ceil(Number(r.weight_kg || 0) / Math.min(45, maxPayloadCap))) : 1;
      let chainStage = '待确认';
      if (effStatus === 'delivered') chainStage = '已回单';
      else if (effStatus === 'land_transfer') chainStage = '陆运接驳中（订单有效）';
      else if (effStatus === 'weather_postponed') chainStage = mem?.reason || '气象顺延（待复飞）';
      else if (effStatus === 'fault_pending') chainStage = '异常待处置';
      else if (effStatus === 'in_flight') chainStage = '作业中';
      else if (effStatus === 'awaiting_b') chainStage = '已派单（待D确认）';
      else if (effStatus === 'assigned') chainStage = mem?.bConfirmed ? 'D已接单' : '已派单（备飞）';
      else if (effStatus === 'cancelled') chainStage = '已取消';
      else if (needsSplitConfirm) chainStage = `超载待确认拆合 (${suggestedBatches}批次)`;
      else if (effStatus === 'pending' && confirmStatus !== 'unconfirmed') {
        chainStage = pendingDispatchStage(mem ?? { hold: Boolean(r.dispatch_hold), dispatchMode: r.dispatch_mode });
      }

      out.push({
        ...r,
        extra,
        status: effStatus,
        confirmStatus,
        needsSplitConfirm,
        suggestedBatches,
        maxPayloadCap,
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

  '/api/orders/score': async ({ orderId, mode, phase }) => sim.scoreForOrder(orderId, mode, phase),
  '/api/orders/split-preview': async ({ orderId, batches }) => sim.previewSplitOrder(orderId, batches),

  // 待回单（已送达但未结算）
  '/api/settle/pending': async () => {
    return { orders: await getPendingSettlementOrders(query, 20) };
  },

  // 今日报表
  '/api/report': async () => getOrderReport(query),

  // 报表导出（CSV，带 BOM，Excel 直接打开不乱码）
  '/api/report/export': handleExportRequest,

  // B 岗三屏接口（D1 / D2 / D3 / 导出预览与下载）
  '/api/d/d1-overview': async () =>
    readReport('d1-overview', {}, () => getD1Overview({ query, simState: sim.state })),
  '/api/d/d2-workbench': async ({ filter }) => getD2Workbench({ query, filter: filter || 'all' }),
  '/api/d/d3-reconcile': async () =>
    readReport('d3-reconcile', {}, () => getD3Reconcile({ query, simState: sim.state })),
  '/api/d/export': handleExportRequest,

  '/api/a/analytics': async (overrides) => {
    return readReport('a-analytics', overrides, () => getFullAnalytics({ query, simState: sim.state, overrides }));
  },

  '/api/a/farmer-profit': async ({ period }) => {
    const profit = await getFarmerProfitSummary(query, {
      userId: null,
      period: ['7d', '30d', 'all'].includes(period) ? period : '30d',
    });
    return { ok: true, profit };
  },

  '/api/orders/merge-suggestions': async ({ proximityM, pairKey, orderIds }) => {
    if (orderIds) {
      const ids = orderIds.split(',');
      if (ids.length < 2 || ids.length > 8 || new Set(ids).size !== ids.length || ids.includes(''))
        throw new AppError('请勾选有效的拼单组合', 400);
      const item = computeMergeSuggestions({ includeAll: true, orderIds: ids }).suggestions[0];
      if (!item) throw new AppError('已选订单不可合并，请重新选择', 409);
      return { ok: true, item };
    }
    if (pairKey) {
      const item = computeMergeSuggestions({ includeAll: true }).suggestions.find(s => s.pairKey === pairKey);
      if (!item) throw new AppError('拼单组合已变化，请返回订单池重新选择', 409);
      return { ok: true, item };
    }
    const res = computeMergeSuggestions({ proximityM: proximityM ?? undefined });
    return { ok: true, ...res };
  },

  '/api/c/import-ledger': async () => ({ ok: true, devices: sim.getLedger() }),

  '/api/a/model-costs': async () => {
    const map = await loadModelCostMap(query);
    const models = [...map.values()].map((row) => {
      const calc = calcDroneDynamicCost(row, 0);
      return {
        ...row,
        depreciation: calc.depreciation,
        perTripBattery: calc.perTripBattery,
        annualBattery: calc.annualBattery,
        annualFixed: calc.annualFixed,
      };
    });
    return { models };
  },
};

const postRoutes = {
  '/api/operations': require('../operations').save,
  '/api/a/cost-reviews': require('../cost_review').approveCost,
  // 成本参数写回数据库，并留一条修改历史（改了什么、旧值→新值、什么时候）
  '/api/cost/param': async (body) => {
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
  '/api/c/import-pool': async (body) => sim.importPoolDrones(body.ids, body.next),
  '/api/orders/confirm-mode': async (body) =>
    sim.setConfirmMode(body?.autoConfirm, body?.defaultDispatchMode),

  // C 岗手动确认订单：{ orderId, action: 'match' | 'to_b' | 'auto_dispatch', droneId? }
  '/api/orders/confirm': async (body) => {
    const r = await sim.confirmOrder(body.orderId, body.action || 'match', body.droneId || null, body.mode, body.phase);
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_confirm',
      targetId: body.orderId,
      summary: r.complianceSummary?.ok === false
        ? `订单 ${body.orderId} 合规闸门拦截`
        : `订单 ${body.orderId} 确认放行（${body.action || 'match'}）`,
    });
    return r;
  },

  '/api/orders/open-pool': async () => {
    sim.state.orderPoolOpen = true;
    return { ok: true, message: '订单池已通' };
  },

  '/api/orders/demo-pair': async () => {
    requireOrderPool();
    const batch = randomUUID();
    const from = sim.state.ports.get('P04');
    const to = sim.state.ports.get('P05');
    if (!from || !to) throw new AppError('演练站点未就绪', 409);
    // 两单同一取送站点，使用同一批次隔离其他演练，全部落库后才同时入池。
    const orders = ['lift', 'downlink'].map((serviceType, i) => ({
      id: orderNumbers.issueNumbers()[0],
      from_port: from.id, to_port: to.id, weight_kg: i ? 6 : 24,
      priority: 'normal', status: 'pending', confirmStatus: 'confirmed', hold: true,
      paymentStatus: 'unpaid', dispatchMode: sim.state.defaultDispatchMode,
      created_at: new Date().toISOString(),
      extra: {
        systemId: nextOrderId(), source: 'c_demo', serviceType, batch, farmerPhone: '—', plotName: to.name,
        farmerName: i ? '顺路下行农户' : '彭城坝合作社', cargoName: i ? '种子' : '柑橘农产品',
        ...(i ? { isDownlinkParcel: true, parcelClass: '普通包裹' } : {}),
      },
    }));
    await transaction(async tx => {
      for (const o of orders) await tx(
        "INSERT INTO delivery_order (id,priority,from_port,to_port,weight_kg,status,extra,confirm_status,dispatch_hold,dispatch_mode) VALUES (?,'normal',?,?,?,'pending',?,'confirmed',1,?)",
        [o.id, o.from_port, o.to_port, o.weight_kg, JSON.stringify(o.extra), o.dispatchMode]);
    });
    addPoolOrders(...orders);
    return { ok: true, orders };
  },

  // 新建一单（C 岗新建撮合 或 B 岗直播来单）
  '/api/orders/new': async (body) => {
    requireOrderPool();
    const ports = await query("SELECT id, name, role FROM vertiport WHERE role<>'standby' ORDER BY id");
    const ids = ports.map((p) => p.id);
    const portById = new Map(ports.map((p) => [p.id, p]));
    const from = body.from_port && ids.includes(body.from_port) ? body.from_port : ids[Math.floor(Math.random() * ids.length)];
    let to = body.to_port && ids.includes(body.to_port) ? body.to_port : ids[Math.floor(Math.random() * ids.length)];
    if (to === from) to = ids.find((x) => x !== from) || to;
    const serviceType = ['lift', 'spray', 'spread', 'patrol', 'downlink'].includes(body.serviceType) ? body.serviceType : 'lift';
    const weight = Number(body.weight_kg) > 0
      ? Number(body.weight_kg)
      : serviceType === 'downlink'
        ? Math.round(2 + Math.random() * 8)
        : serviceType === 'patrol'
          ? 5
          : Math.round(8 + Math.random() * 34);
    const source = body.source === 'd_live' ? 'd_live' : (body.source || 'dispatch');
    const defaultCargo =
      serviceType === 'spray'
        ? '叶面肥药液'
        : serviceType === 'spread'
          ? '有机底肥'
          : serviceType === 'patrol'
            ? '果园病虫害巡检'
            : serviceType === 'downlink'
              ? '种子'
              : '冷链鲜果';
    const extra = {
      source,
      serviceType,
      ...(serviceType === 'downlink' ? { isDownlinkParcel: true, parcelClass: '普通包裹' } : {}),
      ...(source === 'c_demo' && serviceType === 'patrol' ? { operationRadiusKm: 10 } : {}),
      ...(body.purposeBlocked ? { purposeBlocked: true } : {}),
      ...bookingForNewOrder(body.schedule),
      farmerName: String(body.receiverName || (source === 'd_live' ? '直播间农户·李大姐' : '彭城坝合作社')).slice(0, 24),
      farmerPhone: String(body.receiverPhone || '139****8412').slice(0, 20),
      cargoName: String(body.cargoName || defaultCargo).slice(0, 32),
      plotName: String(body.plotName || portById.get(to)?.name || to).slice(0, 48),
      acreage: ['lift', 'downlink'].includes(serviceType) ? 0 : Number(body.acreage || 12),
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
    if (source === 'c_demo') {
      await order._insertPromise;
      return { ok: true, order };
    }
    const [scored] = await Promise.all([sim.scoreForOrder(order.id), order._insertPromise]);
    return scored;
  },

  '/api/a/model-costs': async (body) => {
    const map = await loadModelCostMap(query);
    const current = resolveModelCostParam(body.model, map);
    const modelName = map.has(body.model) ? body.model : current.model;
    const next = {
      model: modelName,
      purchase_price: body.purchase_price != null ? Number(body.purchase_price) : current.purchase_price,
      battery_price: body.battery_price != null ? Number(body.battery_price) : current.battery_price,
      battery_cycles: body.battery_cycles != null ? Number(body.battery_cycles) : current.battery_cycles,
      insurance_year: body.insurance_year != null ? Number(body.insurance_year) : current.insurance_year,
      pilot_year: body.pilot_year != null ? Number(body.pilot_year) : current.pilot_year,
      amort_years: body.amort_years != null ? Number(body.amort_years) : current.amort_years,
      battery_count: body.battery_count != null ? Number(body.battery_count) : current.battery_count,
      annual_sorties: body.annual_sorties != null ? Math.max(0, Math.round(Number(body.annual_sorties))) : current.annual_sorties,
    };
    await query(
      `INSERT INTO drone_model_cost
       (model, purchase_price, battery_price, battery_cycles, insurance_year, pilot_year, amort_years, battery_count, annual_sorties)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         purchase_price=VALUES(purchase_price),
         battery_price=VALUES(battery_price),
         battery_cycles=VALUES(battery_cycles),
         insurance_year=VALUES(insurance_year),
         pilot_year=VALUES(pilot_year),
         amort_years=VALUES(amort_years),
         battery_count=VALUES(battery_count),
         annual_sorties=VALUES(annual_sorties)`,
      [
        next.model, next.purchase_price, next.battery_price, next.battery_cycles,
        next.insurance_year, next.pilot_year, next.amort_years, next.battery_count, next.annual_sorties,
      ]
    );
    await sim.refreshDispatchCostModel();
    await invalidateReports();
    await writeAuditLog({
      query,
      actor: 'A岗运营',
      actionType: 'model_cost_update',
      targetId: next.model,
      summary: `更新机型 ${next.model} 基础成本参数（购机 ¥${next.purchase_price} / 维修 ¥${next.pilot_year} / 年架次基数 ${next.annual_sorties}）`,
    });
    const calc = calcDroneDynamicCost(next, 0);
    return {
      ok: true,
      model: {
        ...next,
        depreciation: calc.depreciation,
        perTripBattery: calc.perTripBattery,
        annualBattery: calc.annualBattery,
        annualFixed: calc.annualFixed,
      },
    };
  },

  // 人工确认派单（支持 mode: 'auto' 自动飞行 | 'confirm_b' D岗确认，以及 businessOverride 经营特批）
  '/api/orders/dispatch': async (body, req) => {
    const orderId = body.orderId;
    const r = await sim.dispatchManual(orderId, body.droneId || null, body.mode || 'auto', {
      businessOverride: Boolean(body.businessOverride),
    });
    await writeAuditLog(r.businessOverride ? {
      query,
      actor: 'C岗调度',
      actionType: 'order_dispatch_business_override',
      targetId: orderId,
      summary: `订单 ${orderId} 经营特批派给 ${r.drone}（${r.mode}）`,
      meta: { operatorId: req.userId, taskId: r.taskId, droneId: r.drone, mode: r.mode, estimatedMargin: r.estimatedMargin },
    } : {
      query,
      actor: 'C岗调度',
      actionType: 'order_dispatch',
      targetId: orderId,
      summary: `订单 ${orderId} 手动派给 ${r.drone || body.droneId || '优选机'}（${body.mode || 'auto'}）`,
    });
    return { ok: true, ...r };
  },

  '/api/orders/release': async ({ orderId, mode }) => sim.releaseOrderHold(orderId, mode),
  '/api/orders/cancel': async ({ orderId }, req) =>
    sim.cancelOrder(orderId, (tx, members, alreadyCancelled) =>
      refundCancelledMiniappOrder(tx, members, alreadyCancelled, { operatorId: req.userId })),

  '/api/orders/split-demo': async (body) => sim.createSplitOrder(body || {}),

  '/api/orders/confirm-split': async ({ orderId, batches }) => {
    const r = await sim.confirmSplitOrder(orderId, batches);
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_confirm_split',
      targetId: orderId,
      summary: `C岗确认超载订单 ${orderId}（${r.originalKg}kg）拆分为 ${r.sorties} 批次多机有序执行`,
    });
    return r;
  },

  '/api/orders/merge-dispatch': async ({ pairKey, orderIds, primaryOrderId, secondaryOrderId, droneId, mergeType, mode }) => {
    const r = await executeMergedDispatch({ pairKey, orderIds, primaryOrderId, secondaryOrderId, droneId, mergeType, mode });
    await writeAuditLog({
      query,
      actor: 'C岗调度',
      actionType: 'order_merge_dispatch',
      targetId: secondaryOrderId,
      summary: `C岗确认智能合单（${mergeType}）· ${(r.orderIds || [secondaryOrderId]).join(' + ')} 派给 ${droneId}`,
    });
    return r;
  },

  '/api/orders/merge-ignore': async ({ pairKey }) => ignoreMergeSuggestion(pairKey),

  '/api/orders/merge-config': body => sim.setMergeRules(body),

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
