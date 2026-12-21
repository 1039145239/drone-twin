const orderNumbers = require('./order_numbers');
const { query, orderTransaction } = require('./db');
const { AppError } = require('./lib/errors');
const { writeAuditLog } = require('./d_service');
const { sortieWorkload } = require('./model_costs');

function calculateReview(flight) {
  const { weightKg, km, model, revenue } = flight;
  const { durationMin, breakdown } = sortieWorkload(weightKg, km, model);
  const margin = Number((revenue - breakdown.floatingTotal).toFixed(2));
  return { ...flight, durationMin, breakdown, margin,
    result: margin < 0 ? '微亏（敬老服务单）' : '盈利' };
}

// 与派单共用事务。保留当时的实际机型、载荷和电量，后续改档不影响既有复核。
async function recordDispatch(tx, taskId, orders, chosen) {
  const head = orders[0];
  const flight = {
    taskId, orderIds: orders.map(o => o.id), droneId: chosen.drone,
    model: chosen.model, capacity: chosen.max_kg, radius: chosen.radius_km, battery: chosen.battery,
    from: head.from_port, destinations: [...new Set(orders.map(o => o.to_port))],
    weightKg: orders.reduce((sum, o) => sum + Number(o.weight_kg), 0),
    km: chosen.workloadKm, revenue: chosen.est_revenue,
    originalDrone: orders.find(o => o.extra?.replacementFor)?.extra.replacementFor || null,
  };
  await writeAuditLog({ query: tx, actor: 'C岗调度', actionType: 'cost_dispatch', targetId: taskId,
    summary: head.id + ' · ' + chosen.drone, meta: flight, required: true });
}

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

async function listReviews() {
  const rows = await query(`SELECT a.meta, t.status, v.id AS verified, r.id AS reviewed
    FROM audit_log a JOIN task t ON t.id=a.target_id
    LEFT JOIN audit_log v ON v.target_id=a.target_id AND v.action_type='cost_verify'
    LEFT JOIN audit_log r ON r.target_id=a.target_id AND r.action_type='cost_review'
    WHERE a.action_type='cost_dispatch'
    ORDER BY a.id DESC`);
  return { flights: rows.map(row => {
    const flight = calculateReview(parse(row.meta));
    return { ...flight, orderIds: flight.orderIds.map(orderNumbers.displayId),
      aborted: row.status === 'aborted', verified: !!row.verified, reviewed: !!row.reviewed };
  }) };
}

async function approveCost({ taskId, replacement }) {
  return orderTransaction(async tx => {
    const [row] = await tx(`SELECT a.meta, t.status FROM task t JOIN audit_log a ON a.target_id=t.id
      WHERE t.id=? AND a.action_type='cost_dispatch' FOR UPDATE`, [taskId]);
    if (!row || row.status === 'aborted') throw new AppError('该架次已中止或不存在，请刷新', 409);
    const flight = calculateReview(parse(row.meta));
    if (replacement && (!flight.originalDrone || flight.margin <= 0))
      throw new AppError('仅有正毛利的换机架次可复核通过', 409);
    const actionType = replacement ? 'cost_review' : 'cost_verify';
    const [prior] = await tx('SELECT id FROM audit_log WHERE target_id=? AND action_type=?', [taskId, actionType]);
    if (!prior) await writeAuditLog({ query: tx, actor: 'A岗核算', actionType, targetId: taskId,
      summary: flight.orderIds.join(' + ') + ' · ' + flight.result, meta: flight, required: true });
    return { ok: true, duplicate: !!prior };
  });
}

module.exports = { calculateReview, recordDispatch, listReviews, approveCost };
