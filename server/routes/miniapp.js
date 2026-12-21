const orderNumbers = require('../order_numbers');
const { query } = require('../db');
const sim = require('../sim');
const { DISTANCE_SCALE } = require('../../shared/pricing.mjs');
const { currentTaskJoinSql, orderGroupKeySql, summarizeFulfillment, parseOrderExtra } = require('../order_fulfillment');
const { AppError } = require('../lib/errors');
const { withAuthAttemptLimit } = require('../middleware/rate_limit');
const { getBillingOrders, getPortsMap, orderFinancialState } = require('../order_reporting');
const { createMiniappPayment, confirmMiniappPayment, refundCancelledMiniappOrder } = require('../miniapp_payments');
const { syncFarmerCreditState, assertCanPlaceOrder, getFarmerProfitSummary } = require('../miniapp_credit');
const {
  getDemoAccounts,
  sendVerificationCode,
  registerUser,
  loginUser,
  resetPassword,
  logoutUser,
  getMe,
  updateProfile,
  applyCertification,
  savePlot,
  deletePlot,
  assertOrderOwner,
  assertPaymentOwner,
  maskPhone,
} = require('../miniapp_users');
const { weatherHeldIds, requireOrderPool } = require('../sim/state');
const { bookingForNewOrder } = require('./orders');

// 拆单的任一架次都可能单独转陆运。只展示已由 D 岗同步的承诺，按最晚送达时间汇总。
function publishedTransfer(members) {
  let latest = null;
  for (const { status, extra } of members) {
    const transfer = extra?.landTransfer;
    if (status === 'delivered' || status === 'cancelled' || !transfer?.active) continue;
    if (!latest || transfer.etaMinutes > latest.etaMinutes) latest = transfer;
  }
  return latest;
}

const getRoutes = {
  '/api/miniapp/auth/demo-accounts': async () => getDemoAccounts(query),

  '/api/miniapp/me': async (input, reply, req, user) => {
    const me = await getMe(query, user);
    const credit = await syncFarmerCreditState(query, user);
    return {
      ...me,
      user: {
        ...me.user,
        canCredit: credit ? credit.canCredit : me.user.canCredit,
        creditLimit: credit?.creditLimit ?? 2000,
        availableCredit: credit?.availableCredit ?? 0,
        usedCredit: credit?.usedCredit ?? 0,
        creditStatus: credit?.creditStatus ?? 'unverified',
        overdueCount: credit?.overdueCount ?? 0,
        overdueAmount: credit?.overdueAmount ?? 0,
      },
      credit,
    };
  },

  '/api/miniapp/bills': async (input, reply, req, user) => {
    const credit = await syncFarmerCreditState(query, user);
    return { ok: true, credit };
  },

  '/api/miniapp/profit': async ({ period }, reply, req, user) => {
    const summary = await getFarmerProfitSummary(query, {
      userId: user.id,
      period: ['7d', '30d', 'all'].includes(period) ? period : '30d',
    });
    return { ok: true, profit: summary };
  },

  // ---- 农户端微信小程序专用读接口 ----
  '/api/miniapp/home': async () => {
    const ports = await query(
      "SELECT id, name, village_id, poi_type, lon, lat, role, status FROM vertiport WHERE role<>'standby' ORDER BY id"
    );
    const drones = [...sim.state.drones.values()];
    const meltActive = Boolean(sim.state.weatherMeltdown?.active);
    const available = meltActive ? 0 : drones.filter((d) => d.phase === 'idle' || d.phase === 'charging').length;
    const flying = drones.filter((d) => d.phase === 'enroute' || d.phase === 'returning' || d.phase === 'takeoff').length;
    return {
      location: '彭城坝低空农服示范区',
      availableDrones: available,
      totalDrones: drones.length,
      flyingDrones: flying,
      etaMin: meltActive ? null : (available > 0 ? 8 : 18),
      vertiports: ports,
      weatherMeltdown: {
        active: meltActive,
        reason: sim.state.weatherMeltdown?.reason || '',
        etaCommitText: sim.state.weatherMeltdown?.etaCommitText || '',
        totalAffected: Number(sim.state.weatherMeltdown?.totalAffected || 0),
      },
      pricing: {
        lift: { label: '无人机吊运', base: 80, baseKg: 5, perKg: 5, baseKm: 3, perKm: 7, unit: 'kg', maxLoad: 95 },
        spray: { label: '无人机打药', base: 30, perAcre: 14, unit: '亩', minAcre: 3 },
        spread: { label: '无人机撒肥', base: 25, perAcre: 11, perKg: 0.6, unit: '亩', minAcre: 3 },
      },
      weather: meltActive
        ? {
            suitable: false,
            badge: '大风熔断 · 暂停飞行',
            tempC: 16,
            wind: '阵风 12 m/s',
            humidity: '84%',
            rainProb: '75%',
            summary: sim.state.weatherMeltdown?.etaCommitText || '阵风 12 米/秒，低空任务暂停。后续安排请查看订单页。',
            hourly: [
              { time: '现在', icon: 'rain', temp: 16, rain: '75%', wind: '12m/s', ok: false },
              { time: '+2h', icon: 'rain', temp: 15, rain: '60%', wind: '14.2m/s', ok: false },
              { time: '+4h', icon: 'cloud', temp: 17, rain: '35%', wind: '8.4m/s', ok: true },
              { time: '+6h', icon: 'cloud-sun', temp: 18, rain: '20%', wind: '4.1m/s', ok: true },
              { time: '+12h', icon: 'sun', temp: 19, rain: '10%', wind: '2.6m/s', ok: true },
              { time: '+24h', icon: 'sun', temp: 21, rain: '8%', wind: '2.1m/s', ok: true },
            ],
          }
        : {
            suitable: true,
            badge: '适飞 · 优',
            tempC: 19,
            wind: '东南风 2 级 (2.4 m/s)',
            humidity: '58%',
            rainProb: '5%',
            summary: '未来 6 小时无降水、风速平缓，非常适合植保打药与山地吊运',
            hourly: [
              { time: '现在', icon: 'sun', temp: 19, rain: '5%', wind: '2.4m/s', ok: true },
              { time: '+2h', icon: 'cloud-sun', temp: 20, rain: '10%', wind: '2.8m/s', ok: true },
              { time: '+4h', icon: 'cloud-sun', temp: 18, rain: '15%', wind: '3.1m/s', ok: true },
              { time: '+6h', icon: 'cloud', temp: 16, rain: '25%', wind: '3.5m/s', ok: true },
              { time: '+12h', icon: 'rain', temp: 14, rain: '65%', wind: '4.6m/s', ok: false },
              { time: '+24h', icon: 'sun', temp: 21, rain: '8%', wind: '2.1m/s', ok: true },
            ],
          },
    };
  },

  '/api/miniapp/orders': async ({ limit: requestedLimit = 60 }, reply, req, user) => {
    const limit = Math.min(120, Math.max(1, requestedLimit));
    const rows = await query(`
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
             ${orderGroupKeySql} AS order_group,
             vp1.name AS from_name, vp2.name AS to_name,
             t.drone_id, t.status AS task_status
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      ${currentTaskJoinSql}
      WHERE ${orderGroupKeySql} IN (
        SELECT order_group FROM (
          SELECT ${orderGroupKeySql} AS order_group, MAX(o.created_at) AS newest
          FROM delivery_order o
          WHERE o.extra->>'$.source' = 'miniapp'
            AND o.extra->>'$.userId' = ?
          GROUP BY order_group
          ORDER BY newest DESC, order_group
          LIMIT ?
        ) recent_groups
      )
      ORDER BY o.created_at DESC, t.planned_depart DESC
    `, [user.id, limit]);

    const parsedRows = [];
    const seenOrderIds = new Set();
    for (const r of rows) {
      if (seenOrderIds.has(r.id)) continue;
      seenOrderIds.add(r.id);
      const extra = parseOrderExtra(r.extra);
      if (extra.source !== 'miniapp' || extra.userId !== user.id) continue;
      parsedRows.push({ r, extra });
    }

    // 将同一拆单组（splitGroupId）的多个后台架次聚合为小程序里的一笔主订单
    const groupMap = new Map();
    const orderedGroups = [];
    for (const entry of parsedRows) {
      const gKey = entry.r.order_group;
      let grp = groupMap.get(gKey);
      if (!grp) {
        grp = [];
        groupMap.set(gKey, grp);
        orderedGroups.push(grp);
      }
      grp.push(entry);
    }

    const snap = sim.snapshot();
    const billing = parsedRows.length
      ? await getBillingOrders(query, await getPortsMap(query), parsedRows.map(({ r }) => r.id))
      : [];
    const billingById = new Map(billing.map((order) => [order.id, order]));
    const items = [];
    let creditCount = 0;
    let creditAmount = 0;
    let unpaidCount = 0;
    let totalAcres = 0;
    let totalKg = 0;

    const weatherHeld = weatherHeldIds();
    for (const grp of orderedGroups) {
      if (items.length >= limit) break;
      grp.sort((a, b) => (Number(a.extra.splitIdx || 1) - Number(b.extra.splitIdx || 1)) || a.r.id.localeCompare(b.r.id));
      const { r, extra } = grp[0];
      const members = grp;
      const legs = grp.map(({ r, extra }) => ({ id: r.id, status: r.status, extra }));
      const progress = summarizeFulfillment(legs, weatherHeld);
      const landTransfer = publishedTransfer(legs);
      const isLandTransfer = Boolean(landTransfer);
      const aggStatus = isLandTransfer ? 'land_transfer' : progress.weatherHeld ? 'weather_postponed' : progress.status;

      const serviceType = extra.serviceType || 'lift';
      const totalWeightKg = Number(
        extra.originalKg || extra.totalKg || members.reduce((s, x) => s + Number(x.r.weight_kg || 0), 0)
      );
      const billed = billingById.get(r.id);
      if (!billed) continue;
      const amount = billed.quote;
      const finance = orderFinancialState(billed);
      const payMode = billed.payMode;
      const canSettle = finance.canPay && finance.settlementStatus === 'pending';
      const isCreditPending = payMode === 'credit' && canSettle;
      const isUnpaid = payMode !== 'credit' && canSettle;
      const isActive = isLandTransfer || progress.inProgress;

      if (extra.source === 'miniapp' || items.length < 25) {
        if (isCreditPending) {
          creditCount++;
          creditAmount += finance.outstandingAmount;
        }
        if (isUnpaid) unpaidCount++;
        if (aggStatus !== 'cancelled') {
          totalAcres += Number(extra.acreage || 0);
          totalKg += totalWeightKg;
        }
      }

      const isDeliveryLeg = (d) => d && !['hovering', 'returning', 'landing', 'idle', 'charging'].includes(d.status);
      const sorties = members.map((x, idx) => {
        const arrived = x.r.status === 'delivered' || x.r.status === 'cancelled';
        const rawLive = arrived ? null : (snap.drones.find((d) => d.orderId === x.r.id)
          || (x.r.drone_id ? snap.drones.find((d) => d.id === x.r.drone_id && d.orderId === x.r.id) : null));
        const liveD = isDeliveryLeg(rawLive) ? rawLive : null;
        return {
          orderId: x.r.id,
          splitIdx: Number(x.extra.splitIdx || idx + 1),
          weightKg: Number(x.r.weight_kg || 0),
          status: x.r.status,
          droneId: weatherHeld.has(x.r.id) || x.extra.landTransfer?.active ? null : liveD?.id || x.r.drone_id || null,
          dronePhase: liveD?.status || null,
          droneStage: liveD?.stage || null,
          legTarget: liveD?.legTarget || 'dest',
          legDistM: arrived ? 0 : (liveD ? (liveD.legDistM ?? liveD.distToDestM) : null),
          legEtaSec: arrived ? 0 : (liveD ? (liveD.legEtaSec ?? liveD.etaSec) : null),
          distToDestM: arrived ? 0 : (liveD ? liveD.distToDestM : null),
          etaSec: arrived ? 0 : (liveD ? liveD.etaSec : null),
        };
      });

      const droneIds = [...new Set(sorties.map((s) => s.droneId).filter(Boolean))];
      const activeSorties = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled');
      const liveMasterSortie = activeSorties.find((s) => s.dronePhase && s.distToDestM != null) || activeSorties[0] || sorties[0];
      const liveFirstDrone = liveMasterSortie?.droneId
        ? snap.drones.find((d) => d.id === liveMasterSortie.droneId && d.orderId === liveMasterSortie.orderId)
        : null;
      const allActivePickup = activeSorties.some((s) => s.legTarget === 'pickup' && s.legDistM != null)
        && activeSorties.every((s) => s.legTarget === 'pickup' || s.legDistM == null);
      const activeDistList = (allActivePickup
        ? activeSorties.map((s) => s.legDistM)
        : activeSorties.map((s) => (s.legTarget === 'dest' ? (s.legDistM ?? s.distToDestM) : s.distToDestM))
      ).filter((v) => v != null);
      const activeEtaList = (allActivePickup
        ? activeSorties.map((s) => s.legEtaSec)
        : activeSorties.map((s) => (s.legTarget === 'dest' ? (s.legEtaSec ?? s.etaSec) : s.etaSec))
      ).filter((v) => v != null);
      const deliveredCount = progress.deliveredCount;

      const item = {
        id: r.id, displayId: orderNumbers.displayId(r.id),
        serviceType,
        serviceLabel:
          serviceType === 'spray'
            ? '无人机打药'
            : serviceType === 'spread'
              ? '无人机撒肥'
              : serviceType === 'patrol'
                ? '植保巡田'
                : serviceType === 'downlink'
                  ? '顺路下行包裹'
                  : '无人机吊运',
        isDownlinkParcel: serviceType === 'downlink' || Boolean(extra.isDownlinkParcel),
        parcelClass: serviceType === 'downlink' ? '普通包裹' : (extra.parcelClass || ''),
        priority: r.priority,
        fromPort: r.from_port,
        toPort: r.to_port,
        fromName: r.from_name || r.from_port,
        toName: r.to_name || r.to_port,
        plotName: extra.plotName || r.to_name || r.to_port,
        weightKg: Number(totalWeightKg.toFixed(1)),
        acreage: Number(extra.acreage || 0),
        crop: extra.crop || '',
        material: extra.material || '',
        schedule: extra.schedule || '立即出发',
        scheduledAt: extra.scheduledAt ?? null,
        scheduledUntil: extra.scheduledUntil ?? null,
        remark: extra.remark || '',
        farmerName: extra.farmerName || '彭城坝农户',
        source: extra.source || 'dispatch',
        status: aggStatus,
        isLandTransfer,
        landTransfer: isLandTransfer ? landTransfer : null,
        legTarget: allActivePickup ? 'pickup' : 'dest',
        droneId: liveMasterSortie?.droneId || droneIds[0] || null,
        droneIds,
        sortieCount: progress.sortieCount,
        deliveredCount,
        cancelledCount: progress.cancelledCount,
        canCancel: progress.canCancel,
        canSettle,
        isActive,
        ...finance,
        sorties,
        amount,
        payMode,
        isCreditPending,
        isUnpaid,
        createdAt: r.created_at,
      };

      if (liveFirstDrone) {
        item.dronePhase = liveFirstDrone.status;
        item.droneStage = liveFirstDrone.stage;
        item.droneLon = liveFirstDrone.lon;
        item.droneLat = liveFirstDrone.lat;
        item.droneAlt = liveFirstDrone.alt;
        item.droneHeading = liveFirstDrone.heading;
        item.droneBattery = liveFirstDrone.battery;
      }
      if (activeDistList.length) {
        item.distToDestM = Math.max(...activeDistList);
      } else if (aggStatus === 'delivered') {
        item.distToDestM = 0;
      }
      if (activeEtaList.length) {
        item.etaSec = Math.max(...activeEtaList);
      } else if (aggStatus === 'delivered') {
        item.etaSec = 0;
      }
      items.push(item);
    }

    const demo = await require('../operations').miniappBatch(user.id);
    const visible = [...items, ...demo].sort((a,b) => +new Date(b.createdAt) - +new Date(a.createdAt)).slice(0, limit);
    return {
      orders: visible,
      weatherMeltdown: {
        active: Boolean(sim.state.weatherMeltdown?.active),
        reason: sim.state.weatherMeltdown?.reason || '',
        etaCommitText: sim.state.weatherMeltdown?.etaCommitText || '',
      },
      stats: {
        total: visible.length,
        active: visible.filter(o => o.isActive).length,
        creditCount,
        creditAmount: Number(creditAmount.toFixed(2)),
        unpaidCount,
        totalAcres: Number(totalAcres.toFixed(1)),
        totalKg: Number(totalKg.toFixed(1)),
      },
    };
  },

  // 实时追踪单笔订单（供小程序美团式地图追踪页面调用）
  '/api/miniapp/order/track': async ({ id: orderId }, reply, req, user) => {
    await assertOrderOwner(query, orderId, user);
    const rows = await query(`
      SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
             vp1.name AS from_name, vp1.lon AS from_lon, vp1.lat AS from_lat,
             vp2.name AS to_name, vp2.lon AS to_lon, vp2.lat AS to_lat,
             t.drone_id
      FROM delivery_order o
      LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
      LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
      ${currentTaskJoinSql}
      WHERE o.id = ?
      LIMIT 1
    `, [orderId]);
    const r = rows[0];
    if (!r) throw new AppError('订单不存在', 404);
    const extra = parseOrderExtra(r.extra);

    let groupRows = [r];
    if (extra.splitGroupId) {
      const sibs = await query(`
        SELECT o.id, o.priority, o.from_port, o.to_port, o.weight_kg, o.status, o.extra, o.created_at,
               vp1.name AS from_name, vp1.lon AS from_lon, vp1.lat AS from_lat,
               vp2.name AS to_name, vp2.lon AS to_lon, vp2.lat AS to_lat,
               t.drone_id
        FROM delivery_order o
        LEFT JOIN vertiport vp1 ON vp1.id = o.from_port
        LEFT JOIN vertiport vp2 ON vp2.id = o.to_port
        ${currentTaskJoinSql}
        WHERE ${orderGroupKeySql} = (SELECT ${orderGroupKeySql} FROM delivery_order o WHERE o.id=?)
        ORDER BY o.created_at ASC, o.id ASC, (t.status = 'done') DESC, t.planned_depart DESC
      `, [r.id]);
      if (sibs.length) {
        const uniqSibs = [];
        const seenSibIds = new Set();
        for (const sr of sibs) {
          if (seenSibIds.has(sr.id)) continue;
          seenSibIds.add(sr.id);
          const se = parseOrderExtra(sr.extra);
          uniqSibs.push({ ...sr, _extra: se });
        }
        groupRows = uniqSibs.sort((a, b) => (Number(a._extra.splitIdx || 1) - Number(b._extra.splitIdx || 1)) || a.id.localeCompare(b.id));
      }
    } else {
      groupRows = [{ ...r, _extra: extra }];
    }

    const masterRow = groupRows[0];
    const masterExtra = masterRow._extra || extra;
    const ports = await query("SELECT id, name, lon, lat FROM vertiport WHERE role<>'standby' ORDER BY id");
    const [billed] = await getBillingOrders(query, new Map(ports.map((port) => [port.id, port])), [masterRow.id]);
    const snap = sim.snapshot();

    const R = 6371000, rad = Math.PI / 180;
    const hav = (la1, lo1, la2, lo2) => {
      const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
      const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(a));
    };

    const totalDistM = Math.max(100, Math.round(hav(Number(masterRow.from_lat), Number(masterRow.from_lon), Number(masterRow.to_lat), Number(masterRow.to_lon)) * DISTANCE_SCALE));
    const members = groupRows;
    const legs = groupRows.map(sr => ({ id: sr.id, status: sr.status, extra: sr._extra }));
    const weatherHeld = weatherHeldIds();
    const progress = summarizeFulfillment(legs, weatherHeld);
    const landTransfer = publishedTransfer(legs);
    const isLandTransfer = Boolean(landTransfer);
    const aggStatus = isLandTransfer ? 'land_transfer' : progress.weatherHeld ? 'weather_postponed' : progress.status;

    const isDeliveryLeg = (d) => d && !['hovering', 'returning', 'landing', 'idle', 'charging'].includes(d.status);
    const sorties = members.map((sr, idx) => {
      const arrived = sr.status === 'delivered' || sr.status === 'cancelled';
      const rawLive = arrived ? null : (snap.drones.find((d) => d.orderId === sr.id)
        || (sr.drone_id ? snap.drones.find((d) => d.id === sr.drone_id && d.orderId === sr.id) : null));
      const liveDrone = isDeliveryLeg(rawLive) ? rawLive : null;
      const grounded = weatherHeld.has(sr.id) || sr._extra?.landTransfer?.active;
      const fallbackDrone = !arrived && !grounded && sr.drone_id ? snap.drones.find((d) => d.id === sr.drone_id) : null;
      const dist = arrived ? 0 : (liveDrone ? liveDrone.distToDestM : totalDistM);
      const eta = arrived ? 0 : (liveDrone ? liveDrone.etaSec : null);
      return {
        orderId: sr.id,
        splitIdx: Number(sr._extra?.splitIdx || idx + 1),
        weightKg: Number(sr.weight_kg),
        status: sr.status,
        droneId: grounded ? null : liveDrone?.id || sr.drone_id || null,
        legTarget: liveDrone?.legTarget || 'dest',
        legDistM: arrived ? 0 : (liveDrone ? (liveDrone.legDistM ?? liveDrone.distToDestM) : totalDistM),
        legEtaSec: arrived ? 0 : (liveDrone ? (liveDrone.legEtaSec ?? liveDrone.etaSec) : null),
        distToDestM: dist,
        etaSec: eta,
        drone: arrived
          ? null
          : (liveDrone || (fallbackDrone && isDeliveryLeg(fallbackDrone) ? { ...fallbackDrone, idleFallback: true, orderId: sr.id } : null)),
      };
    });

    const activeDrones = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled').map((s) => s.drone).filter((d) => d && !d.idleFallback);
    const allTrackDrones = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled').map((s) => s.drone).filter(Boolean);
    const droneActive = activeDrones[0] || null;
    const liveDroneFallback = allTrackDrones[0] || null;

    const undelivered = sorties.filter((s) => s.status !== 'delivered' && s.status !== 'cancelled');
    const allPickup = undelivered.some((s) => s.legTarget === 'pickup') && undelivered.every((s) => s.legTarget === 'pickup' || !s.drone);
    const distToDestM = aggStatus === 'delivered'
      ? 0
      : (undelivered.length
          ? Math.max(...undelivered.map((s) => (allPickup ? (s.legDistM ?? totalDistM) : (s.distToDestM ?? totalDistM))))
          : totalDistM);
    const etaVals = undelivered.map((s) => (allPickup ? s.legEtaSec : s.etaSec)).filter((v) => v != null && v > 0);
    const etaSec = aggStatus === 'delivered' || aggStatus === 'cancelled'
      ? 0
      : isLandTransfer
        ? Math.max(60, Number(landTransfer?.etaMinutes || 25) * 60)
        : (etaVals.length ? Math.max(...etaVals) : null);
    const pctSum = sorties.reduce((sum, s) => {
      if (s.status === 'delivered') return sum + 100;
      if (s.status === 'pending' || s.status === 'cancelled') return sum;
      const spct = Math.max(5, Math.min(98, Math.round((1 - (s.distToDestM ?? totalDistM) / Math.max(totalDistM, s.distToDestM ?? totalDistM)) * 100)));
      return sum + spct;
    }, 0);
    const progressPct = aggStatus === 'delivered' ? 100
      : isLandTransfer ? 35
      : Math.min(99, Math.round(pctSum / Math.max(1, progress.sortieCount)));

    const deliveredCount = progress.deliveredCount;
    let stageLabel = '等待附近飞手接单';
    if (isLandTransfer) stageLabel = landTransfer?.etaCommitText || '气象熔断停飞 · 已转村道地面接驳车送达';
    else if (progress.weatherHeld) stageLabel = '气象停飞 · 等待调度安排';
    else if (aggStatus === 'pending' && masterExtra.paymentRequired && !billed?.fullyPaid) stageLabel = '等待支付成功后安排作业';
    else if (aggStatus === 'delivered') stageLabel = sorties.length > 1 ? `全部 ${sorties.length} 架次已送达 / 作业完成` : '已送达 / 作业完成';
    else if (aggStatus === 'cancelled') stageLabel = '订单已取消';
    else if (aggStatus === 'partial') stageLabel = `合运部分取消 · 已送达 ${deliveredCount}/${progress.sortieCount} · 已取消 ${progress.cancelledCount} 架次`;
    else if (progress.sortieCount > 1) stageLabel = `合运进度 · 已送达 ${deliveredCount}/${progress.sortieCount} 架次`;
    else if (droneActive) {
      if (droneActive.status === 'loading') stageLabel = droneActive.stage === 'to_dest' ? '已抵达起运点，装货中' : '飞手已接单，正在装机备飞';
      else if (droneActive.status === 'takeoff') stageLabel = '无人机正在起飞爬升';
      else if (droneActive.stage === 'to_pickup') stageLabel = '飞手已接单，正在飞往取货点';
      else if (droneActive.stage === 'to_dest') stageLabel = '飞行途中，正在直奔目的地';
      else if (droneActive.status === 'hovering') stageLabel = '已到达目标点，正在现场作业';
    } else if (aggStatus === 'assigned' || aggStatus === 'in_flight') {
      stageLabel = '飞手已接单，正在执行任务';
    }

    const serviceType = masterExtra.serviceType || 'lift';
    const totalWeightKg = Number(masterExtra.originalKg || masterExtra.totalKg || members.reduce((s, x) => s + Number(x.weight_kg || 0), 0));
    return {
      order: {
        id: masterRow.id, displayId: orderNumbers.displayId(masterRow.id),
        serviceType,
        serviceLabel:
          serviceType === 'spray'
            ? '无人机打药'
            : serviceType === 'spread'
              ? '无人机撒肥'
              : serviceType === 'patrol'
                ? '植保巡田'
                : serviceType === 'downlink'
                  ? '顺路下行包裹'
                  : '无人机吊运',
        status: aggStatus,
        isLandTransfer,
        landTransfer: isLandTransfer ? landTransfer : null,
        weightKg: Number(totalWeightKg.toFixed(1)),
        acreage: Number(masterExtra.acreage || 0),
        crop: masterExtra.crop || '',
        plotName: masterExtra.plotName || masterRow.to_name,
        amount: billed?.quote ?? Number(masterExtra.amount ?? 80),
        payMode: masterExtra.payMode || 'wechat',
        ...(billed ? orderFinancialState(billed) : {}),
        canCancel: progress.canCancel,
        splitCount: progress.sortieCount,
        deliveredCount,
        cancelledCount: progress.cancelledCount,
        sorties: sorties.map(({ drone, ...rest }) => rest),
        from: { id: masterRow.from_port, name: masterRow.from_name, lon: Number(masterRow.from_lon), lat: Number(masterRow.from_lat) },
        to: { id: masterRow.to_port, name: masterRow.to_name, lon: Number(masterRow.to_lon), lat: Number(masterRow.to_lat) },
      },
      drone: droneActive || liveDroneFallback || null,
      drones: allTrackDrones,
      tracking: {
        legTarget: allPickup ? 'pickup' : 'dest',
        distToDestM,
        totalDistM,
        etaSec,
        progressPct,
        stageLabel,
      },
      ports: ports.map((p) => ({ id: p.id, name: p.name, lon: Number(p.lon), lat: Number(p.lat) })),
    };
  },
};

function phoneForLimit(raw) {
  const phone = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  return /^1\d{10}$/.test(phone) ? phone : '';
}

const postRoutes = {
  '/api/miniapp/auth/send-code': async (body, req, res) => sendVerificationCode(body, req, res),
  '/api/miniapp/auth/register': async (body, req) => {
    const result = await registerUser(query, body);
    req.userId = result.user.id;
    return result;
  },
  '/api/miniapp/auth/login': async (body, req, res) => {
    const result = await withAuthAttemptLimit(req, res, 'miniapp-login', phoneForLimit(body?.phone), () => loginUser(query, body));
    req.userId = result.user.id;
    return result;
  },
  '/api/miniapp/auth/reset-password': async (body, req, res) =>
    withAuthAttemptLimit(req, res, 'miniapp-reset', phoneForLimit(body?.phone), () => resetPassword(query, body)),
  '/api/miniapp/auth/logout': async (body, req) => logoutUser(query, req),
  '/api/miniapp/profile': async (body, req, res, user) => {
    return updateProfile(query, user, body);
  },
  '/api/miniapp/cert/apply': async (body, req, res, user) => {
    return applyCertification(query, user, body);
  },
  '/api/miniapp/plots/save': async (body, req, res, user) => {
    return savePlot(query, user, body);
  },
  '/api/miniapp/plots/delete': async (body, req, res, user) => {
    return deletePlot(query, user, body);
  },

  // ---- 农户端微信小程序下单、结算、取消 ----
  '/api/miniapp/order': async (body, req, res, user) => {
    requireOrderPool();
    if (user.cert_status !== 'approved') {
      const reason = user.cert_status === 'pending'
        ? '您的实名认证正在 A/B 岗审核中，审核通过后方可下单'
        : user.cert_status === 'rejected'
        ? '您的实名认证未通过，请重新提交审核后再下单'
        : '请先在「我的 → 实名与挂账认证」完成实名认证并通过审核后再下单';
      throw Object.assign(new Error(reason), { statusCode: 403 });
    }
    const ports = await query("SELECT id, name, lon, lat, role FROM vertiport WHERE role<>'standby' ORDER BY id");
    if (!ports.length) throw new Error('暂无可用起降点');
    const portMap = new Map(ports.map((p) => [p.id, p]));

    const serviceType = ['lift', 'spray', 'spread', 'patrol', 'downlink'].includes(body.serviceType) ? body.serviceType : 'lift';
    const priority = body.priority === 'urgent' ? 'urgent' : 'normal';
    const payMode = ['wechat', 'credit', 'unpaid'].includes(body.payMode) ? body.payMode : 'wechat';

    let fromPort = body.fromPort && portMap.has(body.fromPort) ? body.fromPort : 'P04';
    if (!portMap.has(fromPort)) fromPort = ports[0].id;
    let toPort = body.toPort && portMap.has(body.toPort) ? body.toPort : fromPort;

    if ((serviceType === 'lift' || serviceType === 'downlink') && toPort === fromPort) {
      toPort = (ports.find((p) => p.id !== fromPort) || ports[0]).id;
    }

    const acreage = Math.max(0, Number(body.acreage || 0));
    const weightKg = serviceType === 'lift'
      ? Math.max(5, Math.min(95, Number(body.weightKg || 30)))
      : serviceType === 'downlink'
        ? Math.max(1, Math.min(15, Number(body.weightKg || 5)))
        : serviceType === 'patrol'
          ? 5
          : Math.max(10, Math.min(95, Math.round((acreage || 10) * (serviceType === 'spread' ? 4 : 2.5))));

    const pFrom = portMap.get(fromPort);
    const pTo = portMap.get(toPort);
    const { logicalRouteKm, estimateOrderPricing } = require('../../shared/pricing.mjs');
    const km = logicalRouteKm(pFrom, pTo);
    const pricing = estimateOrderPricing({
      serviceType,
      weightKg,
      acreage: acreage || (serviceType === 'patrol' ? 15 : 10),
      km,
      priority,
      fertilizerKg: body.fertilizerKg,
    });
    const amount = pricing.roundedTotal;
    if (!Number.isFinite(weightKg) || !Number.isFinite(amount) || amount <= 0 || amount > 99999999.99) {
      throw Object.assign(new Error('订单计价参数无效'), { statusCode: 400 });
    }
    await assertCanPlaceOrder(query, user, payMode, amount);

    const extra = {
      source: 'miniapp',
      serviceType,
      ...(serviceType === 'downlink' ? { isDownlinkParcel: true, parcelClass: '普通包裹', returnPiggyback: true } : {}),
      acreage: (serviceType === 'lift' || serviceType === 'downlink') ? 0 : Math.max(1, acreage || (serviceType === 'patrol' ? 15 : 10)),
      crop: String(body.crop || '').slice(0, 32),
      material: String(body.material || (serviceType === 'downlink' ? body.crop || '种子' : '')).slice(0, 40),
      plotName: String((serviceType === 'lift' || serviceType === 'downlink') ? pTo.name : (body.plotName || pTo.name)).slice(0, 48),
      ...bookingForNewOrder(body.schedule),
      userId: user.id,
      farmerName: String(user.name || body.farmerName || '彭城坝农户').slice(0, 24),
      farmerPhone: maskPhone(user.phone),
      remark: String(body.remark || '').slice(0, 100),
      payMode,
      paymentRequired: payMode === 'wechat',
      amount,
      km: Number(km.toFixed(2)),
    };

    const purpose = require('../../shared/compliance.mjs').evaluateCargoPurpose({ extra });
    if (!purpose.ok) throw new AppError('用途拦截 · ' + purpose.reason, 400);
    const order = sim.addManualOrder({
      from_port: fromPort,
      to_port: toPort,
      weight_kg: weightKg,
      priority,
      extra,
      hold: payMode === 'wechat' ? true : undefined,
    });
    if (order._insertPromise) await order._insertPromise;

    const { _insertPromise, ...safeOrder } = order;
    return { ok: true, order: { ...safeOrder, ...extra, paymentStatus: 'unpaid', refundStatus: 'none', settlementStatus: 'not_due' } };
  },

  '/api/miniapp/order/pay': async (body, req, res, user) => {
    const { orderId } = body;
    await assertOrderOwner(query, orderId, user);
    return createMiniappPayment(orderId);
  },

  '/api/miniapp/payment/confirm': async (body, req, res, user) => {
    const { paymentId } = body;
    await assertPaymentOwner(query, paymentId, user);
    const { memberIds, releasedIds, ...result } = await confirmMiniappPayment(query, paymentId);
    if (memberIds) sim.markPaymentSucceeded(memberIds, releasedIds);
    const credit = await syncFarmerCreditState(query, user).catch(() => null);
    return { ...result, credit };
  },

  '/api/miniapp/order/cancel': async (body, req, res, user) => {
    const { orderId } = body;
    await assertOrderOwner(query, orderId, user);
    return sim.cancelOrder(orderId, refundCancelledMiniappOrder);
  },
};

module.exports = { getRoutes, postRoutes };
