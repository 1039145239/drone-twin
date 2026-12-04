function parseOrderExtra(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) ?? {}; } catch { return {}; }
}

// 自动拆单沿用主单号，旧直播拆单按组号与起终点归并。
const orderGroupKeySql = `CASE
  WHEN o.extra->>'$.splitGroupId' IS NULL THEN CONCAT('order:', o.id)
  WHEN o.extra->>'$.originalKg' IS NOT NULL OR o.extra->>'$.source' = 'miniapp'
    THEN CONCAT('order:', SUBSTRING_INDEX(o.id, '-', 1))
  ELSE CONCAT('split:', o.extra->>'$.splitGroupId', ':', o.from_port, ':', o.to_port)
END`;

async function getOrderGroup(query, orderId, { lock = false } = {}) {
  if (lock) {
    const ids = [...new Set([orderId.split('-')[0], orderId])];
    await query(`SELECT id FROM delivery_order WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, ids);
  }
  const ids = await query(`
    SELECT o.id FROM delivery_order o
    WHERE ${orderGroupKeySql} = (SELECT ${orderGroupKeySql} FROM delivery_order o WHERE o.id=?)`, [orderId]);
  if (!ids.length) return [];
  const rows = await query(`
    SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.confirm_status, o.dispatch_hold, o.dispatch_mode
    FROM delivery_order o
    WHERE o.id IN (${ids.map(() => '?').join(',')})
    ORDER BY o.id${lock ? ' FOR UPDATE' : ''}`, ids.map((row) => row.id));
  return rows.map((row) => ({ ...row, extra: parseOrderExtra(row.extra) }));
}

function summarizeFulfillment(members) {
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
    canCancel: sortieCount > 0 && members.length === sortieCount && members.every((row) => row.status === 'pending'),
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

module.exports = { parseOrderExtra, orderGroupKeySql, getOrderGroup, summarizeFulfillment, groupOrderRows, deliveryDueAt };
