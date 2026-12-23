const { isDeepStrictEqual } = require('node:util');
const { query, orderTransaction } = require('./db');
const { state, pushAlert, requireOrderPool, addPoolOrders } = require('./sim/state');
const { planBatch, waves, upgradePatrolPromise } = require('../shared/operations.mjs');
const { writeAuditLog } = require('./d_service');
const { invalidateReports } = require('./lib/report_cache');
const { currentTaskJoinSql } = require('./order_fulfillment');
const { issueNumbers, registerOrigin } = require('./order_numbers');
const { AppError } = require('./lib/errors');
async function latest() {
  const [row] = await query(
    "SELECT meta,batch_id FROM audit_log WHERE action_type='ops_transfer' ORDER BY ts DESC,id DESC LIMIT 1",
  );
  const [draft] = await query(
    "SELECT summary,batch_id FROM audit_log WHERE action_type IN ('ops_prepare','ops_write','ops_transfer') ORDER BY ts DESC,id DESC LIMIT 1",
  );
  const [alarm] = await query(
    "SELECT summary,batch_id FROM audit_log WHERE action_type='ops_late' AND batch_id IN (?,?) ORDER BY ts DESC,id DESC LIMIT 1",
    [row?.batch_id ?? null, draft?.batch_id ?? null],
  );
  return {
    draft: draft?.summary,
    batch: typeof row?.meta === 'string' ? JSON.parse(row.meta) : row?.meta || null,
    alarm:
      alarm && alarm.batch_id !== row?.batch_id
        ? '待交接批次 ' + alarm.batch_id.slice(-6) + ' · ' + alarm.summary
        : alarm?.summary,
  };
}
async function sendCleanRate(tx, key, orders) {
  const [sent] = await tx("SELECT summary FROM audit_log WHERE batch_id=? AND action_type='ops_forecast' LIMIT 1", [key]);
  if (sent) return { ok: true, summary: sent.summary, duplicate: true };
  const summary = '已向 A 岗传输近 30 分钟有效订单 ' + orders.length + ' 单';
  await writeAuditLog({ query: tx, actor: 'B岗平台运营', actionType: 'ops_forecast',
    batchId: key, targetId: key, summary, required: true,
    meta: { count: orders.length, minutes: 30, ids: orders.map(o => o.id) } });
  return { ok: true, summary };
}

async function publishRate(config, orders) {
  const key = 'B' + config.seed;
  return orderTransaction(async (tx) => {
    // 清洗成功的批次是速率的唯一来源，重复点击不叠加。
    const [prepared] = await tx(
      "SELECT meta FROM audit_log WHERE batch_id=? AND action_type='ops_prepare' ORDER BY id LIMIT 1 FOR UPDATE", [key]);
    const original = typeof prepared?.meta === 'string' ? JSON.parse(prepared.meta) : prepared?.meta;
    if (original && (original.sourceCap || original.cap) !== (config.sourceCap || config.cap))
      throw new AppError('请先完成本批次的验真去重', 409);

    // 只有 B 岗主动选择才能切换 A 岗所看批次。清洗完成仅更新原批次的数据。
    const [opened] = await tx("SELECT batch_id FROM audit_log WHERE action_type='ops_rate_open' ORDER BY id DESC LIMIT 1");
    const duplicate = opened?.batch_id === key;
    const summary = original ? '接入本批次预测速率' : '预测接口已开通，清洗后自动同步本批有效订单';
    if (!duplicate) await writeAuditLog({ query: tx, actor: 'B岗平台运营', actionType: 'ops_rate_open',
      batchId: key, targetId: key, summary, required: true, meta: { key } });
    if (!original) return { ok: true, summary, waiting: true, duplicate };
    return sendCleanRate(tx, key, orders);
  });
}
// 同一批次的第一次开通和第一次清洗均可能还没有数据库行可锁。
// 调度服务按批次排队，前一次请求回滚后也允许下一次继续。
const pendingBatches = new Map();
async function save(request) {
  const key = request.config.seed;
  const previous = pendingBatches.get(key);
  const slot = Promise.withResolvers();
  pendingBatches.set(key, slot.promise);
  try {
    if (previous) await previous;
    return await saveBatch(request);
  } finally {
    if (pendingBatches.get(key) === slot.promise) pendingBatches.delete(key);
    slot.resolve();
  }
}

const unpack = value => typeof value === 'string' ? JSON.parse(value) : value;
function activePorts() {
  return [...state.ports.values()].filter(p => p.role !== 'standby').sort((a, b) => a.id.localeCompare(b.id));
}

async function receiveNumbers(config, action) {
  const key = 'B' + config.seed;
  const [prior] = await query("SELECT meta FROM audit_log WHERE batch_id=? AND action_type='ops_receive' LIMIT 1", [key]);
  if (prior) {
    const receipt = unpack(prior.meta);
    if (receipt.config.day !== config.day) throw new AppError('接单日期与批次不一致', 409);
    return receipt.numbers;
  }
  if (action === 'transfer' || action === 'late') throw new AppError('请先写入本批次的时效承诺', 409);
  const numbers = issueNumbers(34, config.day);
  await writeAuditLog({ query, actor: 'B岗平台运营', actionType: 'ops_receive', batchId: key, targetId: key,
    summary: '多源接入 34 单', required: true, meta: { config, numbers } });
  return numbers;
}

async function saveBatch({ action, config }) {
  // 新版写入承诺时直接交接。保留旧版 transfer 请求以便补交历史批次。
  const handoff = action === 'write' || action === 'transfer';
  if (handoff) requireOrderPool();
  const ports = activePorts();
  if (
    ![...state.profiles.values()].some(
      (p) => p.reviewStatus === 'approved' && Number(p.maxPayloadKg) === config.cap,
    )
  )
    throw new AppError('请选择已准入机型的载荷', 400);
  let batch;
  try {
    batch = planBatch(config, ports);
  } catch (e) {
    throw new AppError(e.message, 400);
  }
  if (!batch.orders.length) throw new AppError('请检查起降点与订单池', 409);
  if (action === 'forecast') {
    const [receipt] = await query("SELECT meta FROM audit_log WHERE batch_id=? AND action_type='ops_receive' LIMIT 1", ['B' + config.seed]);
    const numbers = unpack(receipt?.meta)?.numbers;
    return publishRate(config, numbers ? planBatch({ ...config, numbers }, ports).orders : batch.orders);
  }
  if (action !== 'prepare' && action !== 'receive' && batch.orders.some(o => !batch.flights.some(f => f.ids.includes(o.id)))) {
    throw new AppError('还有超重订单未拆分', 400);
  }
  const numbers = await receiveNumbers(config, action);
  if (action === 'receive') return { ok: true, numbers, summary: '正在接收 34 单' };
  const { orders, flights } = planBatch({ ...config, numbers }, ports);
  const key = 'B' + config.seed;
  const summary =
    action === 'late'
      ? '模拟超时 · ' + orders[0].id + ' ' + orders[0].dest + ' 超时 ' + (config.threshold + 5) + ' 分钟 · 分拣延误'
      : handoff
        ? `已写入 ${orders.length} 条时效承诺并交接 C 岗 · ${orders.length} 单 / ${flights.length} 架次 / ${new Set(orders.map(o => o.wave)).size} 波次`
        : `清洗 ${batch.rows.length} → ${orders.length} 单 · 拆分 ${config.split.length} 单 · 拼载 ${config.groups.length} 组`;
  const audit = {
    actor: 'B岗平台运营',
    actionType: handoff ? 'ops_transfer' : 'ops_' + action,
    summary,
    batchId: key,
    targetId: key,
    required: true,
  };
  const seen = new Set();
  const tasks =
    !handoff
      ? []
      : flights.map((f) => ({
          id: f.id,
          from_port: f.from,
          to_port: f.to,
          weight_kg: f.kg,
          deadline: new Date(f.promise_time),
          priority: f.extra.cargoName === '急需药品' ? 'urgent' : 'normal',
          status: 'pending',
          confirmStatus: 'unconfirmed',
          hold: true,
          dispatchMode: state.defaultDispatchMode || 'auto',
          created_at: new Date().toISOString(),
          extra: {
            source: 'ops_demo',
            systemId: f.task,
            batch: key,
            serviceType: 'lift',
            ...f.extra,
            wave: waves[f.wave],
            originIds: f.ids,
            promise_time: f.promise_time,
            plotName: f.plot,
          },
        }));
  try {
    const replay = await orderTransaction(async (tx) => {
      // 锁住同一批次的已写承诺，避免重试时重复入池或重复触发超时告警。
      await tx(
        "SELECT id FROM audit_log WHERE id=(SELECT MIN(id) FROM audit_log WHERE batch_id=? AND action_type IN ('ops_prepare','ops_write')) FOR UPDATE",
        [key],
      );
      const events = await tx(
        "SELECT action_type,summary,meta FROM audit_log WHERE batch_id=? AND action_type IN ('ops_write','ops_prepare','ops_transfer','ops_late') ORDER BY id DESC",
        [key],
      );
      const event = (name) => events.find((row) => row.action_type === 'ops_' + name);
      const meta = (row) => (typeof row?.meta === 'string' ? JSON.parse(row.meta) : row?.meta);
      const written = meta(event('write'));
      const transfer = event('transfer');
      const late = event('late');
      // 阈值可在启用告警前调整，其余参数与原始订单必须和上一次承诺完全一致。
      const plan = ({ threshold, ...rest }) => rest;
      const samePlan =
        written &&
        isDeepStrictEqual(plan(written.config), plan(config)) &&
        isDeepStrictEqual(written.orders.map(upgradePatrolPromise), orders);
      if (action === 'write') {
        if ((transfer || late) && !samePlan) throw new AppError('已交接或已启用监控的批次不可修改，请开启新批次', 409);
        if (transfer) return transfer;
        // 承诺、派送订单和交接记录同事务提交。旧版已写入但未交接的批次只需补交。
        if (!samePlan || events[0]?.action_type === 'ops_prepare') {
          await writeAuditLog({ ...audit, query: tx, actionType: 'ops_write',
            summary: `写入 ${orders.length} 条时效承诺`, meta: { config, orders } });
        }
      } else if (action === 'transfer' || action === 'late') {
        if (!written || events[0]?.action_type === 'ops_prepare')
          throw new AppError('请先写入本批次的时效承诺', 409);
        if (!samePlan) throw new AppError('本批次与已写入承诺不一致，请重新确认', 409);
        if (action === 'transfer' && transfer) return transfer;
        if (action === 'late' && late) {
          if (meta(late).threshold !== config.threshold) throw new AppError('本批次监控已启用，不能修改阈值', 409);
          return late;
        }
      } else {
        if (transfer || late) throw new AppError('已交接或已启用监控的批次不可修改，请开启新批次', 409);
        if (
          action === 'prepare' &&
          events[0]?.action_type === 'ops_prepare' &&
          isDeepStrictEqual(meta(events[0]), config)
        )
          return events[0];
      }
      if (!handoff) {
        await writeAuditLog({ ...audit, query: tx, meta: config });
        if (action === 'prepare') {
          const [opened] = await tx("SELECT id FROM audit_log WHERE batch_id=? AND action_type='ops_rate_open' LIMIT 1", [key]);
          if (opened) await sendCleanRate(tx, key, orders);
        }
        return;
      }
      for (const o of tasks) {
        if (seen.has(o.id)) [o.id] = issueNumbers(1, config.day);
        seen.add(o.id);
        await tx(
          "INSERT INTO delivery_order (id,from_port,to_port,weight_kg,deadline,priority,status,extra,confirm_status,dispatch_hold,dispatch_mode) VALUES (?,?,?,?,?,?,'pending',?,'unconfirmed',1,?)",
          [o.id, o.from_port, o.to_port, o.weight_kg, o.deadline, o.priority, JSON.stringify(o.extra), o.dispatchMode],
        );
      }
      await writeAuditLog({ ...audit, query: tx, meta: { key, config, orders, flights } });
    });
    if (replay) return { ok: true, summary: replay.summary, duplicate: true };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new AppError('本批已传输，请勿重复提交', 409);
    throw e;
  }
  if (action === 'late') pushAlert('warn', 'OPS_LATE', '时效承诺告警', summary, null, orders[0].id, false);
  if (handoff) {
    for (const task of tasks) registerOrigin(task.id, task.extra);
    // 定时刷新可能已在事务提交后读到同一批订单。
    const existing = new Set(state.orders.map(order => order.id));
    addPoolOrders(...tasks.filter(task => !existing.has(task.id)));
    await invalidateReports();
  }
  return { ok: true, summary };
}
async function orderRate() {
  // 老版在清洗后直接发送，没有单独的开通事件。
  const [row] = await query(`SELECT chosen.batch_id, rate.ts, rate.meta FROM (
    SELECT batch_id FROM audit_log WHERE action_type IN ('ops_rate_open','ops_forecast')
    ORDER BY (action_type='ops_rate_open') DESC, id DESC LIMIT 1
  ) chosen LEFT JOIN audit_log rate
    ON rate.batch_id=chosen.batch_id AND rate.action_type='ops_forecast'
  ORDER BY rate.id DESC LIMIT 1`);
  if (!row) return { batch: null, connection: null };
  if (!row.meta) return { batch: null, connection: row.batch_id };
  const meta = typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta;
  return { connection: row.batch_id, batch: { id: row.batch_id, at: row.ts, count: meta.count, minutes: meta.minutes } };
}
// 演示来源只向指定农户提供只读投影。按原单逐条显示，不重复创建应收或支付记录。
async function miniappBatch(userId) {
  if (userId !== 'U-DEMO-ZHANG' || process.env.NODE_ENV === 'production' || process.env.DEMO_MINIAPP_ENABLED === 'false') return [];
  const [receipt] = await query("SELECT batch_id,meta,ts FROM audit_log WHERE action_type='ops_receive' ORDER BY id DESC LIMIT 1");
  if (!receipt) return [];
  const [draft] = await query(
    "SELECT action_type,meta FROM audit_log WHERE batch_id=? AND action_type IN ('ops_prepare','ops_write','ops_transfer') ORDER BY id DESC LIMIT 1",
    [receipt.batch_id],
  );
  const { config: initial, numbers } = unpack(receipt.meta);
  const saved = unpack(draft?.meta);
  const config = draft?.action_type === 'ops_prepare' ? saved : saved?.config || { ...initial, groups: [], split: [] };
  // 已交接的航次按交接记录展示，后续起降点调整不应改变原计划。
  const { orders, flights } = draft?.action_type === 'ops_transfer' ? saved : planBatch({ ...config, numbers }, activePorts());
  const tasks = await query(`SELECT o.id, o.extra, o.status, t.drone_id FROM delivery_order o
    ${currentTaskJoinSql}
    WHERE o.extra->>'$.source'='ops_demo' AND o.extra->>'$.batch'=?`, [receipt.batch_id]);
  const legs = tasks.map(t => ({ ...t, extra: unpack(t.extra) })).filter(t => Array.isArray(t.extra.originIds));
  const model = [...state.profiles.values()].find(p => p.reviewStatus === 'approved' && Number(p.maxPayloadKg) === config.cap)?.model;
  return orders.filter(o => o.channel === '小程序').map(o => {
    const planned = flights.filter(f => f.ids.includes(o.id));
    const actual = legs.filter(t => t.extra.originIds.includes(o.id));
    const blocked = !!o.extra.purposeBlocked;
    const merged = planned.some(f => f.ids.length > 1) || actual.some(t => t.extra.mergedFlightId);
    const sorties = actual.length ? actual.map(t => {
      const droneId = state.orders.find(m => m.id === t.id)?.assignedDrone || t.drone_id;
      return { droneId, model: state.profiles.get(droneId)?.model || model };
    }) : planned.map(() => ({ model }));
    const land = actual.find(t => t.extra.landTransfer?.active && t.extra.landTransfer?.etaCommitText)?.extra.landTransfer;
    const status = blocked ? 'blocked' : land ? 'land_transfer' :
      actual.length && actual.every(t => t.status === 'delivered') ? 'delivered' :
      actual.length && actual.every(t => t.status === 'cancelled') ? 'cancelled' :
      actual.some(t => ['in_flight','assigned'].includes(t.status)) ? 'in_flight' : 'pending';
    const label = blocked ? '用途拦截' : status === 'delivered' ? '已送达' : status === 'cancelled' ? '已取消' :
      land ? '转陆运' : merged ? '拼载中' : sorties.length > 1 ? '已拆单' :
      status === 'in_flight' ? '进行中' : actual.length ? '待派单' : draft ? '已清洗' : '已接收';
    return {
      id: o.id, demoBatch: true, createdAt: receipt.ts, serviceType: o.extra.serviceType, serviceLabel: o.extra.cargoName,
      fromName: state.ports.get(o.from)?.name, toName: o.dest, plotName: o.plot, weightKg: o.kg,
      acreage: o.extra.acreage || 0, operationRadiusKm: o.extra.operationRadiusKm, crop: o.crop,
      purposeBlocked: blocked, status, stageLabel: label, isActive: !['blocked','delivered','cancelled'].includes(status),
      isLandTransfer: !!land, landTransfer: land, sorties: blocked ? [] : sorties,
      flightText: blocked ? '合作社顺带交来的建材单 · 禁止派飞' :
        (sorties.length > 1 ? '拆成 ' + sorties.length + ' 个架次 · ' : merged ? '同机拼载 · ' : '') +
        sorties.map(s => [s.droneId, s.model || '待选机'].filter(Boolean).join(' ')).join('、'),
    };
  });
}
module.exports = { save, latest, orderRate, miniappBatch };
