const { parseOrderExtra, summarizeFulfillment } = require('./order_fulfillment');
const { AppError } = require('./lib/errors');

function orderGroupKey(row) {
  const extra = row?.extra || {};
  if (!extra.splitGroupId) return `order:${row.id}`;
  if (extra.originalKg != null || extra.source === 'miniapp') {
    return `order:${String(row.id || '').split('-')[0]}`;
  }
  return `split:${extra.splitGroupId}:${row.from_port || ''}:${row.to_port || ''}`;
}

const DEFAULT_CREDIT_LIMIT = 2000;
const BILL_GRACE_DAYS = 7;
const DUE_SOON_HOURS = 48;
const LONG_TERM_OVERDUE_DAYS = 14;
const MAX_OVERDUE_STRIKES = 3;

async function ensureCreditProfile(query, userId) {
  await query(
    `INSERT IGNORE INTO farmer_credit_profile (user_id, credit_limit, credit_status, overdue_strikes)
     VALUES (?, ?, 'active', 0)`,
    [userId, DEFAULT_CREDIT_LIMIT]
  );
  const [row] = await query('SELECT * FROM farmer_credit_profile WHERE user_id=?', [userId]);
  return row || { user_id: userId, credit_limit: DEFAULT_CREDIT_LIMIT, credit_status: 'active', overdue_strikes: 0, revoked_reason: null };
}

/**
 * 同步农户先用后付账单与四级逾期风控：
 * - 仅在作业送达完成后为 credit 订单生成待付款账单（最晚付款时间 = 完工后 7 天）
 * - 自动核对 settlement 与 miniapp_payment，结清后自动置为 paid
 * - 临期(<=48h)自动推送提醒；逾期触发四级联动（催收通知、关闭先用后付、拦截下新单、长期拖欠取消授信）
 */
async function syncFarmerCreditState(query, user) {
  if (!user?.id) return null;
  const profile = await ensureCreditProfile(query, user.id);

  const orderRows = await query(
    `SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
            vp1.name AS from_name, vp2.name AS to_name,
            (SELECT MAX(t.actual_arrive) FROM task t WHERE t.order_id=o.id) AS completed_at
     FROM delivery_order o
     LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
     LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
     WHERE o.extra->>'$.source' = 'miniapp' AND o.extra->>'$.userId' = ?
     ORDER BY o.created_at DESC LIMIT 200`,
    [user.id]
  );

  // 按合运分组汇总每笔用户订单
  const groups = new Map();
  for (const r of orderRows) {
    const extra = parseOrderExtra(r.extra);
    const key = orderGroupKey({ ...r, extra });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...r, extra });
  }

  const allOrderIds = orderRows.map((r) => r.id);
  const settledSet = new Set();
  const paidSet = new Set();
  if (allOrderIds.length) {
    const ph = allOrderIds.map(() => '?').join(',');
    const stRows = await query(`SELECT order_id FROM settlement WHERE status='settled' AND order_id IN (${ph})`, allOrderIds);
    for (const s of stRows) settledSet.add(s.order_id);
    const pyRows = await query(`SELECT order_id FROM miniapp_payment WHERE status='succeeded' AND order_id IN (${ph})`, allOrderIds);
    for (const p of pyRows) paidSet.add(p.order_id);
  }

  const now = Date.now();
  let inFlightCreditHold = 0;

  for (const members of groups.values()) {
    const main = members.find((m) => Number(m.extra.splitIdx) === 1) || members[0];
    if (main.extra.payMode !== 'credit') continue;
    const progress = summarizeFulfillment(members);
    if (progress.cancelledCount > 0) continue;

    const amount = Number(main.extra.amount || 80);
    const isPaid = paidSet.has(main.id) || members.every((m) => settledSet.has(m.id));

    if (!progress.allDelivered) {
      // 作业中先占用可用额度，但尚未生成待付款账单
      if (!isPaid) inFlightCreditHold += amount;
      continue;
    }

    const arrivals = members.map((m) => new Date(m.completed_at ?? NaN).getTime());
    const hasCompletionTime = arrivals.every(Number.isFinite);
    const completedMs = hasCompletionTime ? Math.max(...arrivals) : now;
    const dueDate = new Date(completedMs + BILL_GRACE_DAYS * 24 * 3600 * 1000);

    if (isPaid) {
      await query(
        `UPDATE farmer_credit_bill SET status='paid', paid_at=COALESCE(paid_at, NOW()) WHERE order_id=? AND status<>'paid'`,
        [main.id]
      );
    } else {
      await query(
        `INSERT INTO farmer_credit_bill (order_id, user_id, amount, due_at, status)
         VALUES (?, ?, ?, ?, 'unpaid')
         ON DUPLICATE KEY UPDATE due_at=IF(status<>'paid' AND ?, ?, due_at)`,
        [main.id, user.id, amount.toFixed(2), dueDate, hasCompletionTime, dueDate]
      );
    }
  }

  const billRows = await query(
    `SELECT b.order_id, b.amount, b.due_at, b.status, b.reminder_count, b.last_reminded_at, b.paid_at, b.created_at,
            o.extra, vp1.name AS from_name, vp2.name AS to_name
     FROM farmer_credit_bill b
     LEFT JOIN delivery_order o ON o.id = b.order_id
     LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
     LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
     WHERE b.user_id = ?
     ORDER BY FIELD(b.status, 'overdue', 'unpaid', 'paid'), b.due_at ASC`,
    [user.id]
  );

  const bills = [];
  const notifications = [];
  let unpaidBillSum = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  let dueSoonCount = 0;
  let maxOverdueDays = 0;
  let newlyOverdue = 0;

  for (const b of billRows) {
    const dueMs = new Date(b.due_at).getTime();
    const amt = Number(b.amount || 0);
    const extra = parseOrderExtra(b.extra);
    const isPointToPoint = !extra.serviceType || extra.serviceType === 'lift' || extra.serviceType === 'downlink';
    const routeLabel = isPointToPoint
      ? `${b.from_name || '起运点'} → ${b.to_name || '送达点'}`
      : `${extra.plotName || b.to_name || '作业地块'}`;

    let status = b.status;
    let overdueDays = 0;
    let dueSoon = false;

    if (status !== 'paid') {
      unpaidBillSum += amt;
      if (dueMs < now) {
        if (status !== 'overdue') newlyOverdue += 1;
        status = 'overdue';
        overdueDays = Math.max(1, Math.ceil((now - dueMs) / (24 * 3600 * 1000)));
        maxOverdueDays = Math.max(maxOverdueDays, overdueDays);
        overdueCount += 1;
        overdueAmount += amt;
        await query(
          `UPDATE farmer_credit_bill
           SET status='overdue', reminder_count=reminder_count+1, last_reminded_at=NOW()
           WHERE order_id=? AND (status<>'overdue' OR last_reminded_at IS NULL OR last_reminded_at < NOW() - INTERVAL 6 HOUR)`,
          [b.order_id]
        );
        notifications.push({
          level: 'bad',
          code: 'BILL_OVERDUE',
          orderId: b.order_id,
          title: `账单 ${b.order_id} 已逾期 ${overdueDays} 天（欠款 ¥${amt.toFixed(2)}）`,
          detail: '先用后付权限已暂停且暂不可下新单，请立即前往待付款账单结清尾款',
        });
      } else if (dueMs - now <= DUE_SOON_HOURS * 3600 * 1000) {
        dueSoon = true;
        dueSoonCount += 1;
        const remainHours = Math.max(1, Math.ceil((dueMs - now) / (3600 * 1000)));
        notifications.push({
          level: 'warn',
          code: 'BILL_DUE_SOON',
          orderId: b.order_id,
          title: `账单 ${b.order_id} 将在 ${remainHours} 小时后到期`,
          detail: `待付 ¥${amt.toFixed(2)}（${routeLabel}），请按时结清以维持先用后付授信`,
        });
      }
    }

    bills.push({
      orderId: b.order_id,
      amount: amt,
      routeLabel,
      serviceType: extra.serviceType || 'lift',
      dueAt: new Date(dueMs).toISOString(),
      status,
      dueSoon,
      overdueDays,
      paidAt: b.paid_at ? new Date(b.paid_at).toISOString() : null,
    });
  }

  let creditStatus = profile.credit_status || 'active';
  let overdueStrikes = Number(profile.overdue_strikes || 0) + newlyOverdue;
  let revokedReason = profile.revoked_reason || '';

  if (creditStatus !== 'revoked') {
    if (maxOverdueDays >= LONG_TERM_OVERDUE_DAYS || overdueStrikes >= MAX_OVERDUE_STRIKES) {
      creditStatus = 'revoked';
      revokedReason = `长期拖欠账款（逾期 ${maxOverdueDays} 天 / 累计逾期 ${overdueStrikes} 次），已取消先用后付授信资格`;
    } else if (overdueCount > 0) {
      creditStatus = 'frozen';
    } else if (creditStatus === 'frozen' && overdueCount === 0) {
      // 结清所有逾期账单后自动恢复先用后付权限
      creditStatus = 'active';
    }
  }

  if (
    creditStatus !== profile.credit_status ||
    overdueStrikes !== Number(profile.overdue_strikes || 0) ||
    revokedReason !== (profile.revoked_reason || '')
  ) {
    await query(
      `UPDATE farmer_credit_profile SET credit_status=?, overdue_strikes=?, revoked_reason=? WHERE user_id=?`,
      [creditStatus, overdueStrikes, revokedReason || null, user.id]
    );
  }

  const creditLimit = Number(profile.credit_limit || DEFAULT_CREDIT_LIMIT);
  const usedCredit = Number((unpaidBillSum + inFlightCreditHold).toFixed(2));
  const availableCredit = Number(Math.max(0, creditLimit - usedCredit).toFixed(2));
  const isCertified = user.certStatus === 'approved' || user.cert_status === 'approved';
  const canCredit = Boolean(isCertified && creditStatus === 'active' && overdueCount === 0 && availableCredit > 0);

  let creditDenyReason = '';
  if (!isCertified) creditDenyReason = '暂未开通先用后付（需先完成实名认证审核）';
  else if (creditStatus === 'revoked') creditDenyReason = revokedReason || '长期拖欠，已取消先用后付授信资格';
  else if (overdueCount > 0 || creditStatus === 'frozen') creditDenyReason = `有 ${overdueCount} 笔逾期未付款账单，先用后付已关闭`;
  else if (availableCredit <= 0) creditDenyReason = '当前可用赊账额度已用完，结清后恢复';

  if (creditStatus === 'revoked') {
    notifications.unshift({
      level: 'bad',
      code: 'CREDIT_REVOKED',
      title: '先用后付授信资格已取消',
      detail: revokedReason || '因长期拖欠账款，平台已取消先用后付授信，请联系 D 岗处理',
    });
  }

  return {
    creditLimit,
    usedCredit,
    availableCredit,
    creditStatus: isCertified ? creditStatus : 'unverified',
    canCredit,
    creditDenyReason,
    overdueCount,
    overdueAmount: Number(overdueAmount.toFixed(2)),
    dueSoonCount,
    unpaidBillCount: bills.filter((b) => b.status !== 'paid').length,
    isFirstOrder: groups.size === 0,
    bills,
    notifications,
  };
}

async function assertCanPlaceOrder(query, user, payMode, orderAmount) {
  const credit = await syncFarmerCreditState(query, user);
  if (!credit) return null;

  // 规则 ③：只要存在逾期未付款账单，不付款不能下另一单
  if (credit.overdueCount > 0) {
    throw new AppError(
      `您有 ${credit.overdueCount} 笔逾期账单（欠款 ¥${credit.overdueAmount.toFixed(2)}），请先前往个人中心「待付款账单」结清后再下新单`,
      409,
      { code: 'OVERDUE_BLOCK', overdueCount: credit.overdueCount, overdueAmount: credit.overdueAmount }
    );
  }

  if (payMode === 'credit') {
    if (!credit.canCredit) {
      throw new AppError(credit.creditDenyReason || '暂未开通先用后付', 403, { code: 'CREDIT_UNAVAILABLE' });
    }
    if (Number(orderAmount || 0) > credit.availableCredit) {
      throw new AppError(
        `本次金额 ¥${Number(orderAmount).toFixed(2)} 超出个人可用赊账额度 ¥${credit.availableCredit.toFixed(2)}，请改选立即支付或先结清待付款账单`,
        409,
        { code: 'CREDIT_LIMIT_EXCEEDED', availableCredit: credit.availableCredit }
      );
    }
  }
  return credit;
}

/**
 * 农户视角收益看板（每日/每批次净收益 + 按周期对比历史收益）
 */
async function getFarmerProfitSummary(query, { userId = null, period = '30d' } = {}) {
  const days = period === '7d' ? 7 : period === 'all' ? 365 : 30;
  const params = [];
  let userFilter = '';
  if (userId) {
    userFilter = " AND o.extra->>'$.userId' = ?";
    params.push(userId);
  }

  const rows = await query(
    `SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
            vp1.name AS from_name, vp2.name AS to_name
     FROM delivery_order o
     LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
     LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
     WHERE o.status <> 'cancelled'${userFilter}
     ORDER BY o.created_at DESC LIMIT 300`,
    params
  );

  const now = Date.now();
  const curStart = now - days * 24 * 3600 * 1000;
  const prevStart = now - days * 2 * 24 * 3600 * 1000;

  const dayMap = new Map();
  const batches = [];
  let curGross = 0;
  let curFee = 0;
  let curNet = 0;
  let curLaborSaved = 0;
  let prevNet = 0;
  let prevOrders = 0;

  // 去重合运子单，按主单口径核算农户净收益
  const seenGroup = new Set();
  for (const r of rows) {
    const extra = parseOrderExtra(r.extra);
    const gk = orderGroupKey({ ...r, extra });
    if (seenGroup.has(gk)) continue;
    seenGroup.add(gk);

    const svc = extra.serviceType || 'lift';
    const kg = Number(extra.originalKg || r.weight_kg || 20);
    const acres = Number(extra.acreage || 0);
    const droneFee = Number(extra.groupQuote || extra.amount || 140);

    // 农户真实经营产出测算：抢鲜溢价/增产保收 + 替代传统人工/背运省工收益
    let grossValue = 0;
    let laborSaved = 0;
    if (svc === 'lift') {
      // 山地果蔬无人机吊运：鲜果抢鲜溢价+损耗降低(¥14/kg) + 节省山路背运人工(¥4.5/kg)
      grossValue = Math.round(kg * 18.5 + 95);
      laborSaved = Math.round(kg * 4.5 + 40);
    } else if (svc === 'downlink') {
      // 农村生活物资与农资回程顺路下行：免专车进镇采购省时省路费 + 及时农资保障价值
      grossValue = Math.round(kg * 9.5 + 52);
      laborSaved = Math.round(kg * 3.5 + 25);
    } else if (svc === 'patrol') {
      // 植保巡田监测：提前预警病虫害减损 + 替代人工巡园省工
      const effAcres = Math.max(5, acres || 15);
      grossValue = Math.round(effAcres * 42);
      laborSaved = Math.round(effAcres * 15);
    } else if (svc === 'spray') {
      // 无人机精喷打药：防虫保产增收 + 省工省药约 ¥145/亩
      const effAcres = Math.max(5, acres || 10);
      grossValue = Math.round(effAcres * 145);
      laborSaved = Math.round(effAcres * 38);
    } else {
      // 无人机撒肥：均匀追肥增产 + 省工约 ¥115/亩
      const effAcres = Math.max(5, acres || 10);
      grossValue = Math.round(effAcres * 115);
      laborSaved = Math.round(effAcres * 32);
    }
    const netProfit = Number((grossValue - droneFee).toFixed(2));
    const ts = new Date(r.created_at || now).getTime();
    const dayStr = new Date(ts).toISOString().slice(5, 10);

    if (period === 'all' || ts >= curStart) {
      curGross += grossValue;
      curFee += droneFee;
      curNet += netProfit;
      curLaborSaved += laborSaved;

      if (!dayMap.has(dayStr)) {
        dayMap.set(dayStr, { date: dayStr, orders: 0, grossValue: 0, droneFee: 0, netProfit: 0 });
      }
      const dObj = dayMap.get(dayStr);
      dObj.orders += 1;
      dObj.grossValue += grossValue;
      dObj.droneFee += droneFee;
      dObj.netProfit = Number((dObj.netProfit + netProfit).toFixed(2));

      batches.push({
        orderId: r.id,
        date: dayStr,
        serviceType: svc,
        serviceLabel:
          svc === 'spray'
            ? '精准打药'
            : svc === 'spread'
              ? '农资撒肥'
              : svc === 'patrol'
                ? '植保巡田'
                : svc === 'downlink'
                  ? '顺路下行包裹'
                  : '鲜果吊运',
        targetLabel:
          svc === 'lift' || svc === 'downlink'
            ? `${r.from_name || r.from_port}→${r.to_name || r.to_port}`
            : (extra.plotName || r.to_name || r.to_port),
        farmerName: extra.farmerName || '彭城坝农户',
        grossValue,
        droneFee: Number(droneFee.toFixed(2)),
        laborSaved,
        netProfit,
        roiPct: droneFee > 0 ? Math.round((netProfit / droneFee) * 100) : 100,
      });
    } else if (ts >= prevStart && ts < curStart) {
      prevNet += netProfit;
      prevOrders += 1;
    }
  }

  // 生成完整连续日期序列（最近 7 天或按实际有单日期排序），保证图表起伏直观
  let dailySeries = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (dailySeries.length < 2) {
    // 若当前周期样本极少，补齐近 5 天 0 基线点让趋势图正常渲染
    const baseDays = [];
    for (let i = 4; i >= 0; i--) {
      const ds = new Date(now - i * 24 * 3600 * 1000).toISOString().slice(5, 10);
      baseDays.push(dayMap.get(ds) || { date: ds, orders: 0, grossValue: 0, droneFee: 0, netProfit: 0 });
    }
    dailySeries = baseDays;
  }

  // 若无历史周期数据则以当期 84% 作为同期基线参考并标注口径
  const hasRealPrev = prevOrders > 0;
  const compareBaseNet = hasRealPrev ? Number(prevNet.toFixed(2)) : Number((curNet * 0.84).toFixed(2));
  const growthPct = compareBaseNet > 0 ? Number((((curNet - compareBaseNet) / compareBaseNet) * 100).toFixed(1)) : 0;

  return {
    period,
    days,
    totalOrders: batches.length,
    totalGrossValue: Number(curGross.toFixed(2)),
    totalDroneFee: Number(curFee.toFixed(2)),
    totalNetProfit: Number(curNet.toFixed(2)),
    totalLaborSaved: Number(curLaborSaved.toFixed(2)),
    avgBatchProfit: batches.length ? Number((curNet / batches.length).toFixed(2)) : 0,
    prevPeriodNetProfit: compareBaseNet,
    hasRealPrevPeriod: hasRealPrev,
    growthPct,
    dailySeries: dailySeries.slice(-10),
    batches: batches.slice(0, 15),
  };
}

module.exports = {
  DEFAULT_CREDIT_LIMIT,
  ensureCreditProfile,
  syncFarmerCreditState,
  assertCanPlaceOrder,
  getFarmerProfitSummary,
};
