const { randomUUID } = require('node:crypto');
const { transaction } = require('./db');
const { getOrderGroup, summarizeFulfillment } = require('./order_fulfillment');
const { writeAuditLog } = require('./d_service');

const FARMER = '小程序农户';
const SIM_REFUND_ACTOR = '系统模拟退款';

async function ensureMiniappPaymentTables(query) {
  await query(`
    CREATE TABLE IF NOT EXISTS miniapp_payment (
      id VARCHAR(40) PRIMARY KEY,
      order_id VARCHAR(24) NOT NULL UNIQUE,
      amount DECIMAL(10,2) NOT NULL,
      status ENUM('pending','succeeded','cancelled') NOT NULL,
      created_at DATETIME(3) NOT NULL,
      succeeded_at DATETIME(3) NULL,
      KEY idx_mp_succeeded (succeeded_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS miniapp_refund (
      id VARCHAR(40) PRIMARY KEY,
      order_id VARCHAR(24) NOT NULL UNIQUE,
      payment_id VARCHAR(40) NULL,
      amount DECIMAL(10,2) NOT NULL,
      status ENUM('succeeded') NOT NULL,
      succeeded_at DATETIME(3) NOT NULL,
      KEY idx_mr_succeeded (succeeded_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

function paymentError(message, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}

async function lockMiniappOrder(tx, orderId) {
  const members = await getOrderGroup(tx, orderId, { lock: true });
  const main = members.find((member) => Number(member.extra.splitIdx) === 1) ?? members[0];
  if (!main) throw paymentError('订单不存在', 404);
  if (main.extra.source !== 'miniapp') throw paymentError('该订单请由 D 岗回单结算');
  return { main, members, progress: summarizeFulfillment(members) };
}

async function ledgerReceipts(query, members) {
  const ids = members.map((member) => member.id);
  return query(`SELECT id, amount FROM settlement WHERE status='settled' AND order_id IN (${ids.map(() => '?').join(',')})`, ids);
}

function sumReceipts(receipts) {
  return receipts.reduce((sum, entry) => sum + Math.round(Number(entry.amount) * 100), 0) / 100;
}

function paymentDto(payment, orderId, status = payment.status) {
  return {
    ok: true, orderId, paymentId: payment.id ?? null, paymentStatus: status,
    amount: Number(payment.amount), channel: 'simulation',
  };
}

function checkPaymentWindow(main, progress) {
  if (progress.cancelledCount) throw paymentError('订单已取消或含已取消架次，不能支付');
  if (main.extra.payMode !== 'wechat' && !progress.allDelivered) {
    throw paymentError('订单尚未全部送达，暂不能支付挂账');
  }
}

async function createMiniappPayment(orderId) {
  return transaction(async (tx) => {
    const { main, members, progress } = await lockMiniappOrder(tx, orderId);
    checkPaymentWindow(main, progress);
    const [payment] = await tx('SELECT id, amount, status FROM miniapp_payment WHERE order_id=? FOR UPDATE', [main.id]);
    if (payment?.status === 'succeeded') return paymentDto(payment, main.id);

    const received = sumReceipts(await ledgerReceipts(tx, members));
    const outstanding = Number((Number(main.extra.amount ?? 80) - received).toFixed(2));
    if (received > 0 && outstanding <= 0) {
      return paymentDto({ amount: received }, main.id, 'succeeded');
    }
    if (!Number.isFinite(outstanding) || outstanding <= 0) throw paymentError('订单待付金额无效');
    if (payment?.status === 'pending') return paymentDto(payment, main.id);
    if (payment) throw paymentError('该支付单已关闭，请刷新订单');

    const id = 'PAY-' + randomUUID();
    await tx("INSERT INTO miniapp_payment (id,order_id,amount,status,created_at) VALUES (?,?,?,'pending',?)",
      [id, main.id, outstanding.toFixed(2), new Date()]);
    await writeAuditLog({
      query: tx, required: true, actor: FARMER, actionType: 'payment_pending', targetId: main.id, batchId: id,
      summary: `发起模拟支付 ¥${outstanding.toFixed(2)}`, meta: { paymentId: id, amount: outstanding },
    });
    return paymentDto({ id, amount: outstanding, status: 'pending' }, main.id);
  });
}

async function confirmMiniappPayment(query, paymentId) {
  const [found] = await query('SELECT order_id FROM miniapp_payment WHERE id=?', [paymentId]);
  if (!found) throw paymentError('支付单不存在', 404);
  return transaction(async (tx) => {
    const { main, members, progress } = await lockMiniappOrder(tx, found.order_id);
    checkPaymentWindow(main, progress);
    const [payment] = await tx('SELECT id, amount, status FROM miniapp_payment WHERE id=? FOR UPDATE', [paymentId]);
    if (payment?.status === 'succeeded') return paymentDto(payment, main.id);
    if (payment?.status !== 'pending') throw paymentError('支付单已关闭');
    const received = sumReceipts(await ledgerReceipts(tx, members));
    const outstanding = Number((Number(main.extra.amount ?? 80) - received).toFixed(2));
    if (outstanding <= 0 || outstanding !== Number(payment.amount)) throw paymentError('待付金额已变化，请刷新订单');

    await tx("UPDATE miniapp_payment SET status='succeeded', succeeded_at=? WHERE id=?", [new Date(), paymentId]);
    const releasedIds = members.filter((member) => member.status === 'pending' && member.confirm_status === 'confirmed')
      .map((member) => member.id);
    if (main.extra.paymentRequired && releasedIds.length) {
      await tx(`UPDATE delivery_order SET dispatch_hold=0 WHERE id IN (${releasedIds.map(() => '?').join(',')})`, releasedIds);
    }
    await writeAuditLog({
      query: tx, required: true, actor: FARMER, actionType: 'payment_success', targetId: main.id, batchId: paymentId,
      summary: `模拟支付成功 ¥${outstanding.toFixed(2)}`, meta: { paymentId, amount: outstanding },
    });
    return {
      ...paymentDto(payment, main.id, 'succeeded'),
      memberIds: members.map((member) => member.id),
      releasedIds: main.extra.paymentRequired ? releasedIds : [],
    };
  });
}

// 整单取消和本地退款共用一套锁，原收款流水保留，退款单独记账。
async function refundCancelledMiniappOrder(tx, members, alreadyCancelled) {
  const main = members.find((member) => Number(member.extra.splitIdx) === 1) ?? members[0];
  if (main.extra.source !== 'miniapp') return { refundId: null, refundStatus: 'none', refundAmount: 0 };
  const [prior] = await tx('SELECT id, amount, status FROM miniapp_refund WHERE order_id=?', [main.id]);
  if (prior) return { refundId: prior.id, refundStatus: prior.status, refundAmount: Number(prior.amount) };

  const [payment] = await tx('SELECT id, amount, status FROM miniapp_payment WHERE order_id=? FOR UPDATE', [main.id]);
  if (payment?.status === 'pending') {
    await tx("UPDATE miniapp_payment SET status='cancelled' WHERE id=?", [payment.id]);
  }
  const receipts = await ledgerReceipts(tx, members);
  const amount = Number((sumReceipts(receipts) + (payment?.status === 'succeeded' ? Number(payment.amount) : 0)).toFixed(2));
  if (!alreadyCancelled) {
    await writeAuditLog({
      query: tx, required: true, actor: FARMER, actionType: 'order_cancel', targetId: main.id,
      summary: '小程序取消整单', meta: { orderIds: members.map((member) => member.id) },
    });
  }
  if (amount <= 0) return { refundId: null, refundStatus: 'none', refundAmount: 0 };

  const id = 'REF-' + randomUUID();
  const paymentId = payment?.status === 'succeeded' ? payment.id : null;
  await tx("INSERT INTO miniapp_refund (id,order_id,payment_id,amount,status,succeeded_at) VALUES (?,?,?,?,'succeeded',?)",
    [id, main.id, paymentId, amount.toFixed(2), new Date()]);
  await writeAuditLog({
    query: tx, required: true, actor: SIM_REFUND_ACTOR, actionType: 'refund_success', targetId: main.id, batchId: id,
    summary: `取消订单，模拟退款 ¥${amount.toFixed(2)}`, meta: { refundId: id, paymentId, receipts: receipts.map((receipt) => receipt.id), amount },
  });
  return { refundId: id, refundStatus: 'succeeded', refundAmount: amount };
}

module.exports = { ensureMiniappPaymentTables, createMiniappPayment, confirmMiniappPayment, refundCancelledMiniappOrder };
