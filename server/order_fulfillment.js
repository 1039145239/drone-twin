const { AppError } = require('./lib/errors');

function parseOrderExtra(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) ?? {}; } catch { return {}; }
}

// 每单只返回一次。待补派单不能带出旧机号，已补派单按最新有效任务跟踪。
const currentTaskJoinSql = `LEFT JOIN task t ON t.id = (
  SELECT candidate.id FROM task candidate
  WHERE candidate.order_id = o.id AND o.status IN ('assigned','in_flight','delivered')
    AND candidate.status <> 'aborted'
  ORDER BY candidate.planned_depart DESC, candidate.id DESC LIMIT 1
)`;

// 自动拆单沿用主单号，旧直播拆单按组号与起终点归并。
const orderGroupKeySql = `CASE
  WHEN o.extra->>'$.splitGroupId' IS NULL THEN CONCAT('order:', o.id)
  WHEN o.extra->>'$.originalKg' IS NOT NULL OR o.extra->>'$.source' = 'miniapp'
    THEN CONCAT('order:', SUBSTRING_INDEX(o.id, '-', 1))
  ELSE CONCAT('split:', o.extra->>'$.splitGroupId', ':', o.from_port, ':', o.to_port)
END`;

async function findGroupIds(query, orderIds) {
  const rows = await query(`
    SELECT o.id FROM delivery_order o
    WHERE ${orderGroupKeySql} IN (
      SELECT ${orderGroupKeySql} FROM delivery_order o WHERE o.id IN (${orderIds.map(() => '?').join(',')})
    )`, orderIds);
  return rows.map(({ id }) => id);
}

// Use orderTransaction (READ COMMITTED). Split creation locks the primary order.
async function lockOrderGroups(tx, requestedIds) {
  const members = new Set(await findGroupIds(tx, requestedIds));
  const targets = [...new Set([...members, ...requestedIds].flatMap((id) => [id.split('-')[0], id]))];
  const rows = await tx(`SELECT id FROM delivery_order FORCE INDEX (PRIMARY)
    WHERE id IN (${targets.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, targets);
  const locked = new Set(rows.map(({ id }) => id));
  const current = await findGroupIds(tx, requestedIds);
  if (current.length !== members.size || current.some((id) => !locked.has(id) || !members.has(id))) {
    throw new AppError('订单架次已变化，请刷新后重试', 409);
  }
  return current;
}

async function getOrderGroup(query, orderId, { lock = false } = {}) {
  const ids = await (lock ? lockOrderGroups(query, [orderId]) : findGroupIds(query, [orderId]));
  if (!ids.length) return [];
  const rows = await query(`
    SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.confirm_status, o.dispatch_hold, o.dispatch_mode
    FROM delivery_order o
    WHERE o.id IN (${ids.map(() => '?').join(',')})
    ORDER BY o.id`, ids);
  return rows.map((row) => ({ ...row, extra: parseOrderExtra(row.extra) }));
}

function summarizeFulfillment(members, weatherHeldIds) {
  const weatherHeld = members.some(row => row.status === 'pending' &&
    (row.extra?.landTransfer?.active || weatherHeldIds?.has(row.id)));
  const sortieCount = Math.max(members.length, ...members.map((row) => Number(row.extra?.totalSorties) || 1));
  const deliveredCount = members.filter((row) => row.status === 'delivered').length;
  const cancelledCount = members.filter((row) => row.status === 'cancelled').length;
  const inFlight = members.some((row) => row.status === 'in_flight');
  const assigned = members.some((row) => row.status === 'assigned' || row.status === 'awaiting_b');
  const allDelivered = sortieCount > 0 && deliveredCount === sortieCount;
  const allCancelled = sortieCount > 0 && cancelledCount === sortieCount;
  const partiallyCancelled = cancelledCount > 0 && !allCancelled;
  const status = allDelivered ? 'delivered' : allCancelled ? 'cancelled' : partiallyCancelled ? 'partial'
    : inFlight || deliveredCount > 0 ? 'in_flight' : assigned ? 'assigned' : 'pending';
  return {
    status, sortieCount, deliveredCount, cancelledCount, inFlight,
    allDelivered, allCancelled, partiallyCancelled,
    weatherHeld,
    canCancel: !weatherHeld && sortieCount > 0 && members.length === sortieCount && members.every((row) => row.status === 'pending'),
    inProgress: !allDelivered && !allCancelled && members.some((row) => !['delivered', 'cancelled'].includes(row.status)),
  };
}

function groupOrderRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.order_group)) groups.set(row.order_group, []);
    groups.get(row.order_group).push({ ...row, extra: parseOrderExtra(row.extra) });
  }
  return [...groups.values()].map((members) => members.sort((a, b) =>
    Number(a.extra.splitIdx ?? 1) - Number(b.extra.splitIdx ?? 1) || a.id.localeCompare(b.id)));
}

function deliveryDueAt(order, plannedArrival) {
  const cutoff = order.deadline ?? order.extra?.scheduledUntil ?? plannedArrival;
  const time = cutoff == null ? NaN : new Date(cutoff).getTime();
  return Number.isFinite(time) ? time : null;
}

module.exports = { currentTaskJoinSql, parseOrderExtra, orderGroupKeySql, lockOrderGroups, getOrderGroup, summarizeFulfillment, groupOrderRows, deliveryDueAt };
