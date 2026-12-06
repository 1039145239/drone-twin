const { orderGroupKeySql, summarizeFulfillment, groupOrderRows, deliveryDueAt } = require('./order_fulfillment');
const { calcSettlementDetail } = require('./order_pricing');

const BUSINESS_TIME_ZONE = 'Asia/Shanghai';
const businessClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const DAY_MS = 86400000;

function businessTime(value) {
  if (value == null) return { day: '', hour: null };
  const parts = Object.fromEntries(businessClock.formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function dayKey(value) {
  return businessTime(value).day;
}

function shiftDay(day, days) {
  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

function formatBusinessTime(value) {
  return value == null ? '' : new Date(value).toLocaleString('zh-CN', { timeZone: BUSINESS_TIME_ZONE, hourCycle: 'h23' });
}

async function getPortsMap(query) {
  const ports = await query('SELECT id, name, village_id, lon, lat FROM vertiport');
  return new Map(ports.map((p) => [p.id, p]));
}

function deliveryTiming(members, allDelivered) {
  if (!allDelivered || members.some((member) => !member.actual_arrive)) return { deliveredAt: null, onTime: null };
  const times = members.map((member) => ({
    arrived: Number(new Date(member.actual_arrive)), due: deliveryDueAt(member, member.planned_arrive),
  }));
  return {
    deliveredAt: new Date(Math.max(...times.map(({ arrived }) => arrived))),
    onTime: times.every(({ due }) => Number.isFinite(due)) ? times.every(({ arrived, due }) => arrived <= due) : null,
  };
}

async function getBillingOrders(query, portMap, ids = []) {
  const scope = ids.length
    ? `WHERE ${orderGroupKeySql} IN (SELECT ${orderGroupKeySql} FROM delivery_order o WHERE o.id IN (${ids.map(() => '?').join(',')}))`
    : '';
  const rows = await query(`
    SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
           ${orderGroupKeySql} AS order_group, s.amount AS received_amount, s.ts AS receipt_at,
           p.id AS payment_id, p.status AS payment_status, p.amount AS payment_amount, p.succeeded_at AS paid_at,
           r.id AS refund_id, r.amount AS refund_amount, r.succeeded_at AS refund_at,
           t.planned_arrive, t.actual_arrive, t.drone_id AS task_drone_id, o.deadline
    FROM delivery_order o LEFT JOIN settlement s ON s.order_id = o.id AND s.status = 'settled'
    LEFT JOIN miniapp_payment p ON p.order_id = o.id
    LEFT JOIN miniapp_refund r ON r.order_id = o.id AND r.status = 'succeeded'
    LEFT JOIN task t ON t.id = (
      SELECT completed.id FROM task completed
      WHERE o.status = 'delivered' AND completed.order_id = o.id AND completed.actual_arrive IS NOT NULL
      ORDER BY completed.actual_arrive DESC, completed.id DESC LIMIT 1
    )
    ${scope}
    ORDER BY o.created_at DESC, o.id
  `, ids);
  return groupOrderRows(rows).map((members) => {
    const primary = members[0];
    const progress = summarizeFulfillment(members);
    const weight = Number(primary.extra.originalKg ?? primary.extra.totalKg
      ?? members.reduce((sum, row) => sum + Number(row.weight_kg), 0));
    const detail = calcSettlementDetail({ ...primary, weight_kg: weight }, portMap);
    const isMiniappQuote = detail.source === 'miniapp' && primary.extra.amount != null;
    const quote = isMiniappQuote ? Number(primary.extra.amount) : detail.total;
    const receipts = members.filter((row) => row.receipt_at);
    const cashReceipts = receipts.map((row) => ({ at: row.receipt_at, amount: Number(row.received_amount) }));
    if (primary.payment_status === 'succeeded') cashReceipts.push({ at: primary.paid_at, amount: Number(primary.payment_amount) });
    const grossReceived = Number(cashReceipts.reduce((sum, entry) => sum + entry.amount, 0).toFixed(2));
    const refundAmount = Number(primary.refund_amount ?? 0);
    const received = Number((grossReceived - refundAmount).toFixed(2));
    const receiptRecognized = progress.allDelivered;
    const fullyPaid = cashReceipts.length > 0 && (received >= quote
      || (!isMiniappQuote && (progress.sortieCount === 1 || (progress.allDelivered && receipts.length === progress.sortieCount))));
    const { deliveredAt, onTime } = deliveryTiming(members, progress.allDelivered);
    const paymentSettlesOnDelivery = primary.payment_status === 'succeeded' && deliveredAt;
    const settledAt = fullyPaid && receiptRecognized
      ? new Date(Math.max(...cashReceipts.map(({ at }) => new Date(at).getTime()), paymentSettlesOnDelivery ? deliveredAt.getTime() : 0))
      : null;
    const amount = progress.cancelledCount || fullyPaid ? 0 : Math.max(0, Number((quote - received).toFixed(2)));
    const formulaText = isMiniappQuote ? `小程序整单报价 ¥${quote.toFixed(2)}` : detail.formulaText;

    return {
      ...primary, weight_kg: weight, members, ...progress,
      ...detail, quote, received, grossReceived, refundAmount, cashReceipts, fullyPaid,
      receiptRecognized, settledAt, amount, formulaText, deliveredAt, onTime,
    };
  }).sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || a.id.localeCompare(b.id));
}

function orderFinancialState(order) {
  const paymentStatus = order.payment_status === 'succeeded' || order.fullyPaid
    || (order.grossReceived > 0 && order.refundAmount >= order.grossReceived) ? 'succeeded'
    : order.payment_status ?? (order.grossReceived > 0 ? 'partial' : 'unpaid');
  const settlementStatus = order.allCancelled ? 'cancelled' : order.partiallyCancelled ? 'review'
    : order.settledAt ? 'settled' : order.allDelivered ? 'pending' : 'not_due';
  return {
    paymentStatus,
    refundStatus: order.refund_id ? 'succeeded' : 'none',
    refundId: order.refund_id,
    refundAmount: order.refundAmount,
    refundedAt: order.refund_at,
    settlementStatus,
    settledAt: order.settledAt,
    receivedAmount: order.received,
    paidAmount: order.grossReceived,
    outstandingAmount: order.amount,
    canPay: order.source === 'miniapp' && !order.cancelledCount && !order.fullyPaid
      && (order.payMode === 'wechat' || order.allDelivered),
  };
}

// 下单按创建日期，送达与架次成本按实际到达日期，收款按结算流水日期。
function summarizeOrderPeriod(orders, from, to) {
  const includes = (value) => {
    const day = dayKey(value);
    return day !== '' && day >= from && day <= to;
  };
  const result = {
    orders: 0, delivered: 0, deliveredSorties: 0, undatedDelivered: 0, undatedSorties: 0,
    onTimeCount: 0, onTimeSamples: 0, billableCount: 0, billableSorties: 0, settledCount: 0, cashReceived: 0, settledRevenue: 0,
    grossReceived: 0, refundedAmount: 0, unfulfilledReceipts: 0, receivable: 0, pendingAmount: 0, creditPending: 0,
  };
  for (const order of orders) {
    if (order.status !== 'cancelled' && includes(order.created_at)) {
      result.orders++;
      // 应收按当期下单且整单履约的订单汇总，待结取这批订单的实际余额。
      if (order.allDelivered) {
        result.billableCount++;
        result.billableSorties += order.sortieCount;
        result.receivable += order.received + order.amount;
        result.pendingAmount += order.amount;
        if (order.payMode === 'credit') result.creditPending += order.amount;
        if (!order.deliveredAt) result.undatedDelivered++;
      }
      result.undatedSorties += order.members.filter((member) => member.status === 'delivered' && !member.actual_arrive).length;
    }
    if (includes(order.deliveredAt)) {
      result.delivered++;
      if (order.onTime !== null) {
        result.onTimeSamples++;
        if (order.onTime) result.onTimeCount++;
      }
    }
    if (includes(order.settledAt)) result.settledCount++;
    for (const member of order.members) {
      if (member.status === 'delivered' && includes(member.actual_arrive)) result.deliveredSorties++;
    }
    for (const receipt of order.cashReceipts) {
      if (!includes(receipt.at)) continue;
      result.grossReceived += receipt.amount;
      if (order.receiptRecognized) result.settledRevenue += receipt.amount;
      else result.unfulfilledReceipts += receipt.amount;
    }
    if (includes(order.refund_at)) {
      result.refundedAmount += order.refundAmount;
      if (order.receiptRecognized) result.settledRevenue -= order.refundAmount;
      else result.unfulfilledReceipts -= order.refundAmount;
    }
  }
  result.cashReceived = result.grossReceived - result.refundedAmount;
  for (const key of ['cashReceived', 'grossReceived', 'refundedAmount', 'settledRevenue', 'unfulfilledReceipts', 'receivable', 'pendingAmount', 'creditPending']) {
    result[key] = Number(result[key].toFixed(2));
  }
  return {
    ...result,
    onTimeRate: result.onTimeSamples ? Math.round(100 * result.onTimeCount / result.onTimeSamples) : null,
  };
}

function summarizeOrderMonth(orders, today) {
  const from = `${today.slice(0, 7)}-01`;
  return summarizeOrderPeriod(orders, from, today);
}

module.exports = {
  businessTime, dayKey, shiftDay, formatBusinessTime, getPortsMap, getBillingOrders, orderFinancialState,
  summarizeOrderPeriod, summarizeOrderMonth,
};
