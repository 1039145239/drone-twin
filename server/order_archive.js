const { displayId } = require('./order_numbers');
const { currentTaskJoinSql, parseOrderExtra } = require('./order_fulfillment');
const archiveClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function businessId(row) {
  return displayId(row.id);
}

function systemId(row) {
  const extra = parseOrderExtra(row.extra);
  if (!extra.systemId) return row.id;
  // C 岗拆单复制了主单的系统号，子架次沿用其数据库主键的序号后缀。
  if (extra.splitGroupId && extra.splitIdx > 1 && row.id.endsWith('-' + extra.splitIdx))
    return extra.systemId + '-' + extra.splitIdx;
  return extra.systemId;
}

function archiveEntry(row) {
  const extra = parseOrderExtra(row.extra);
  const transfer = extra.landTransfer;
  const label = extra.purposeBlocked ? '用途拦截' : row.status === 'cancelled' ? '已取消' :
    row.status === 'delivered' ? '已送达' : transfer?.active ? '转陆运' :
    row.status === 'in_flight' || row.actual_depart ? '进行中' : row.status === 'assigned' ? '已接单' : '待接单';
  const assigned = extra.assignedAt || row.assigned_at;
  const at = label === '转陆运' ? transfer.pushedAt :
    label === '已送达' ? row.actual_arrive :
    label === '进行中' ? row.actual_depart || extra.inFlightAt || assigned :
    label === '已接单' ? assigned : extra.faultAt;
  return { orderId: businessId(row), systemId: systemId(row), droneId: row.drone_id || '—', status: label,
    updatedAt: archiveClock.format(new Date(at || row.created_at)) };
}

async function getArchive(query, { from = '', to = '', limit = 100 } = {}) {
  const rows = await query(`SELECT o.id,o.status,o.extra,o.created_at,t.drone_id,t.actual_depart,t.actual_arrive,
      t.planned_depart AS assigned_at
    FROM delivery_order o ${currentTaskJoinSql}
    ORDER BY o.created_at DESC, o.id`);
  const entries = rows.map(archiveEntry).filter(r => {
    const date = r.updatedAt.slice(0, 10);
    return (!from || date >= from) && (!to || date <= to);
  }).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  return { total: entries.length, rows: entries.slice(0, limit) };
}

function exceptionTimes(orders) {
  const all = orders.flatMap(o => o.members).map(row => parseOrderExtra(row.extra));
  const last = (field, time) => all.filter(o => o[field] != null)
    .sort((a,b) => Number(b[time] || 0) - Number(a[time] || 0))[0]?.[field];
  const seconds = ms => ms == null ? null : Math.max(0.001, Number((ms / 1000).toFixed(3)));
  const land = all.map(o => o.landTransfer).filter(t => t?.etaCommitText)
    .sort((a,b) => +new Date(b.pushedAt) - +new Date(a.pushedAt))[0];
  return { replacementSec: seconds(last('replacementMs','replacedAt')), splitSec: seconds(last('splitElapsedMs','splitAt')),
    landMinutes: land?.etaMinutes ?? null };
}

module.exports = { businessId, systemId, getArchive, archiveEntry, exceptionTimes };
