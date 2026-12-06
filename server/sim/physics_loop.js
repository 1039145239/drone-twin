const { query, transaction } = require('../db');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');
const { invalidateReports } = require('../lib/report_cache');
const { setTimeout: delay } = require('node:timers/promises');

const log = logger.child({ module: 'flight-loop' });
const pendingRecoveries = new Set();

function drainPendingRecoveries() {
  return Promise.all(pendingRecoveries);
}

function reportStateWriteFailure(err) {
  log.warn({ err }, 'flight state write failed');
}
const {
  state,
  CRUISE_MPS,
  SPEED_MODE_MPS,
  BATTERY_PER_M,
  CHARGE_PCT_PER_S,
  CONFLICT_H,
  CONFLICT_V,
  getFleetCruiseMps,
  pushAlert,
  logEvent,
  dispatchConflict,
} = require('./state');
const {
  haversine,
  bearing,
  pointInActiveNoFly,
  planSafePath,
  smoothstep01,
  slewAngleDeg,
  clearManualNfzState,
  setupLeg,
  legPoint,
  legAlt,
  nextWaypointsForTakeoff,
} = require('./pathfinding');
const {
  flagConfirmationTimeout,
  flagDeliveryTimeout,
  redispatch,
  updatePendingControl,
} = require('./dispatch_engine');

const LOW_BATTERY_RETURN_PCT = 35;
const MANUAL_ARRIVE_RADIUS_M = 28;
const MANUAL_PICKUP_MAX_ALT_M = 18;
const MANUAL_DELIVER_MAX_ALT_M = 15;

function findNearestPort(lat, lon, maxDistM = 90) {
  let best = null;
  let bestDist = maxDistM;
  for (const port of state.ports.values()) {
    const dist = haversine(lat, lon, port.lat, port.lon);
    if (dist < bestDist) {
      bestDist = dist;
      best = port;
    }
  }
  return best;
}

function resetManualVelocity(d) {
  d.speedCmd = 0;
  d.climbCmd = 0;
  d.manTargetFwd = 0;
  d.manTargetLat = 0;
  d.manTargetClimb = 0;
  d.manTargetYaw = 0;
  d.manFwd = 0;
  d.manLat = 0;
  d.manClimb = 0;
  d.manYawRate = 0;
  d.bankNorm = 0;
}

function shouldAutoReturnForBattery(d) {
  const policy = state.fleetPolicy;
  if (policy?.returnHomeAfterDelivery) return true;
  if (policy && policy.autoLowBatteryReturn === false) return false;
  const threshold = Number(policy?.lowBatteryThresholdPct ?? LOW_BATTERY_RETURN_PCT);
  return d.battery < threshold;
}

/**
 * 送达卸货后的状态转移：
 * - 电量充足且未开启完单自动归巢时，在送达起降点就地降落待命接下一单，避免空驶返航；
 * - 电量低于阈值（且开启自动返航）、开启完单归巢或处于气象熔断时，自动返航回常驻母巢充电。
 */
function transitionAfterDelivery(d, destPort) {
  d.payloadLoaded = false;
  d.hatchLocked = true;
  if (shouldAutoReturnForBattery(d) || state.weatherMeltdown.active || !destPort) {
    const back = d.home;
    d.parkPort = back;
    d.landedAway = false;
    d.toId = back.id;
    setupLeg(d, { lon: d.lon, lat: d.lat }, back, 22);
    d.speedCur = 2.5;
    d.phase = 'returning';
    d.stage = 'returning';
    return;
  }
  d.parkPort = destPort;
  d.landedAway = false;
  d.from = null;
  d.to = null;
  d.toId = destPort.id;
  d.stage = null;
  d.landingAlt0 = Math.max(0.5, d.alt);
  d.landingDur = d.alt > 2 ? 3.0 : 0.35;
  d.timer = d.landingDur;
  d.phase = 'landing';
}

async function recordDelivery(d, order) {
  if (!d.taskId || d._recordingArrival || (d._arrivalRetryAt || 0) > Date.now()) return;
  const taskId = d.taskId;
  const wasManual = d.phase === 'manual';
  if (d._arrival?.taskId !== taskId) d._arrival = { taskId, at: new Date() };
  const arrivedAt = d._arrival.at;
  d._recordingArrival = true;
  try {
    const updated = await query(
      `UPDATE task t JOIN delivery_order o ON o.id=t.order_id
       SET t.actual_arrive=?, t.status='arrived', o.status='delivered'
       WHERE t.id=? AND o.id=? AND o.status IN ('assigned','in_flight')`,
      [arrivedAt, taskId, order.id]
    );
    if (!updated.affectedRows) {
      const [saved] = await query(
        "SELECT t.actual_arrive FROM task t JOIN delivery_order o ON o.id=t.order_id WHERE t.id=? AND o.id=? AND o.status='delivered'",
        [taskId, order.id]
      );
      if (!saved?.actual_arrive) throw new Error('订单或任务已变更');
    }
    flagDeliveryTimeout(order, arrivedAt.getTime());
    order.status = 'delivered';
    if (d.taskId === taskId && d.phase === 'enroute') {
      d.phase = 'delivering';
      d.stage = 'working';
      d.timer = 6;
    } else if (d.taskId === taskId && (wasManual || d.phase === 'manual')) {
      const destPort = state.ports.get(order.to_port) || findNearestPort(d.lat, d.lon);
      d.manual = false;
      d.manualHolder = null;
      clearManualNfzState(d);
      resetManualVelocity(d);
      transitionAfterDelivery(d, destPort);
      pushAlert(
        'info',
        'MANUAL_DELIVERY_DONE',
        `B岗手动送达已回单：${d.id}`,
        `订单 ${order.id} 已送达「${destPort?.name || order.to_port}」并完成回单，已自动交还控制权${d.phase === 'returning' ? '并低电返航充电' : '，就地待命接单'}。`,
        d.id,
        order.id,
        false
      );
    }
    logEvent('landing', 1, d.id, { phase: 'delivered', orderId: order.id, manual: wasManual }, taskId);
    if (updated.affectedRows) {
      if (state.droneYearSorties instanceof Map) {
        state.droneYearSorties.set(d.id, Number(state.droneYearSorties.get(d.id) || 0) + 1);
      }
      void invalidateReports();
    }
    delete d._arrival;
    delete d._arrivalRetryAt;
  } catch (e) {
    d._arrivalRetryAt = Date.now() + 1000;
    log.warn({ err: e, orderId: order.id }, 'delivery write failed');
  } finally {
    delete d._recordingArrival;
  }
}

// ---------------- 单个机体的推进 ----------------
function addMileage(d, fromLat, fromLon) {
  const travelled = haversine(fromLat, fromLon, d.lat, d.lon);
  if (travelled <= 0) return;
  d.mileageSince ??= new Date().toISOString();
  d.cumDistM += travelled;
}

function step(d, dt) {
  const ts = state.timeScale || 1;
  const scaled = dt * ts;

  switch (d.phase) {
    case 'manual': {
      // 手动手感保留实时阻尼与稳定转向，水平位移、升降与速率读数跟随全局倍速（1x / 2x / 3x）
      const stale = Date.now() - (d.lastCmd || 0) > 450;
      const tgtFwd = stale ? 0 : (d.manTargetFwd ?? d.speedCmd ?? 0);
      const tgtLat = stale ? 0 : (d.manTargetLat ?? 0);
      const tgtClb = stale ? 0 : (d.manTargetClimb ?? d.climbCmd ?? 0);
      const tgtYaw = stale ? 0 : (d.manTargetYaw ?? 0);

      const alpha = 1 - Math.exp(-8.5 * dt);
      d.manFwd = (d.manFwd || 0) + (tgtFwd - (d.manFwd || 0)) * alpha;
      d.manLat = (d.manLat || 0) + (tgtLat - (d.manLat || 0)) * alpha;
      d.manClimb = (d.manClimb || 0) + (tgtClb - (d.manClimb || 0)) * alpha;
      d.manYawRate = (d.manYawRate || 0) + (tgtYaw - (d.manYawRate || 0)) * alpha;

      if (Math.abs(d.manFwd) < 0.02 && tgtFwd === 0) d.manFwd = 0;
      if (Math.abs(d.manLat) < 0.02 && tgtLat === 0) d.manLat = 0;
      if (Math.abs(d.manClimb) < 0.02 && tgtClb === 0) d.manClimb = 0;
      if (Math.abs(d.manYawRate) < 0.1 && tgtYaw === 0) d.manYawRate = 0;

      if (d.manYawRate) {
        d.heading = ((((d.heading || 0) + d.manYawRate * dt) % 360) + 360) % 360;
      }

      const rad = ((d.heading || 0) * Math.PI) / 180;
      const northM = (d.manFwd * Math.cos(rad) - d.manLat * Math.sin(rad)) * scaled;
      const eastM = (d.manFwd * Math.sin(rad) + d.manLat * Math.cos(rad)) * scaled;
      const { lat, lon } = d;
      d.lat += northM / 110574;
      d.lon += eastM / (111320 * Math.cos((d.lat * Math.PI) / 180));

      const stepM = Math.hypot(northM, eastM);
      const climbStepM = Math.abs(d.manClimb * scaled);
      addMileage(d, lat, lon);
      d.alt = Math.max(0, Math.min(150, d.alt + d.manClimb * scaled));
      const maxManualSpd = Math.max(9, getFleetCruiseMps());
      d.speedCur = Math.hypot(d.manFwd, d.manLat) * ts;
      d.vz = d.manClimb * ts;
      d.accelNorm = Math.max(-1, Math.min(1, d.manFwd / maxManualSpd));
      d.bankNorm = Math.max(-1, Math.min(1, d.manLat / Math.max(8, maxManualSpd * 0.85)));
      d.battery = Math.max(0, d.battery - (stepM + climbStepM * 0.4) * BATTERY_PER_M);
      const hitZone = pointInActiveNoFly(d.lat, d.lon);
      d.offRoute = !!hitZone;
      d.nfzZone = hitZone ? { id: hitZone.id, name: hitZone.name } : null;
      if (hitZone) {
        if (d._lastManualNfzId !== hitZone.id) {
          d._lastManualNfzId = hitZone.id;
          pushAlert(
            'critical',
            'NFZ_INTRUSION',
            `手动飞行闯入禁飞区：${d.id}`,
            `已进入「${hitZone.name}」(${hitZone.id})，请立即操纵驶离禁飞空域！`,
            d.id,
            d.orderId || null,
            true
          );
        }
      } else if (d._lastManualNfzId) {
        d._lastManualNfzId = null;
      }
      if (d.alt <= 0.25 && tgtClb <= 0) {
        d.alt = 0;
      }

      // B 岗手动操控订单履约闭环：飞抵取货点低空自动装货，飞抵送达点低空自动签收回单并交还控制权
      if (d.orderId) {
        const activeOrder = state.orders.find((o) => o.id === d.orderId);
        if (activeOrder && (activeOrder.status === 'assigned' || activeOrder.status === 'in_flight')) {
          if (d.stage === 'to_pickup') {
            const pickup = state.ports.get(activeOrder.from_port);
            const dest = state.ports.get(activeOrder.to_port);
            if (pickup && dest && haversine(d.lat, d.lon, pickup.lat, pickup.lon) <= MANUAL_ARRIVE_RADIUS_M && d.alt <= MANUAL_PICKUP_MAX_ALT_M) {
              d.payloadLoaded = true;
              d.stage = 'to_dest';
              d.fromId = pickup.id;
              d.toId = dest.id;
              d.from = pickup;
              d.to = dest;
              d.dirty = true;
              if (activeOrder.status === 'assigned') {
                activeOrder.status = 'in_flight';
                query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [activeOrder.id]).catch(reportStateWriteFailure);
              }
              pushAlert(
                'info',
                'MANUAL_PICKUP_DONE',
                `B岗手动取货完成：${d.id}`,
                `已抵达「${pickup.name}」并完成装货，请继续飞往「${dest.name}」送达。`,
                d.id,
                activeOrder.id,
                false
              );
            }
          } else if (d.stage === 'to_dest') {
            const dest = state.ports.get(activeOrder.to_port);
            if (dest && haversine(d.lat, d.lon, dest.lat, dest.lon) <= MANUAL_ARRIVE_RADIUS_M && d.alt <= MANUAL_DELIVER_MAX_ALT_M) {
              void recordDelivery(d, activeOrder);
            }
          }
        }
      }
      break;
    }
    case 'idle':
    case 'awaiting_b':
    case 'fault':
      if (d.phase === 'idle' || d.phase === 'awaiting_b') {
        const anchor = d.parkPort || d.home;
        if (anchor) {
          d.lon = anchor.lon;
          d.lat = anchor.lat;
        }
        d.alt = 0;
      }
      if (d.phase === 'fault') {
        d.alt = Math.max(0, d.alt - 25 * scaled);
      }
      d.speedCur = 0;
      d.simSpeedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      d.bankNorm = 0;
      d.offRoute = false;
      break;

    case 'loading':
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-8 * scaled);
      d.simSpeedCur = (d.simSpeedCur || 0) * Math.exp(-8 * scaled);
      d.accelNorm = 0;
      d.bankNorm = 0;
      if (d.alt > 12) {
        const nextAlt = d.alt + (12 - d.alt) * Math.min(1, scaled * 4);
        d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
        d.alt = nextAlt;
      } else {
        d.vz = 0;
      }
      if (d.timer <= 0) {
        d.phase = 'takeoff';
        d.takeoffAlt0 = d.alt || 0;
        d.takeoffAlt1 = 30;
        d.takeoffDur = d.stage === 'to_dest' && d.takeoffAlt0 > 4 ? 2.6 : 4.5;
        d.timer = d.takeoffDur;
      }
      break;

    case 'takeoff': {
      if (d.timer > 0) d.timer -= scaled;
      const dur = d.takeoffDur || 4.5;
      const u = Math.max(0, Math.min(1, 1 - Math.max(0, d.timer) / dur));
      const alt0 = d.takeoffAlt0 ?? 0;
      const alt1 = d.takeoffAlt1 ?? 30;
      const nextAlt = alt0 + (alt1 - alt0) * smoothstep01(u);
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;

      const plan = nextWaypointsForTakeoff(d);
      if (plan) {
        const tgtBrg = bearing(d.lat, d.lon, plan.to.lat, plan.to.lon);
        // 起飞升空过 20% 后平稳转向目标航向
        if (u > 0.2) {
          d.heading = slewAngleDeg(d.heading, tgtBrg, 195 * scaled);
        }
      }
      // 起飞后段自然前倾准备平飞，避免速度突跳
      const creep = u > 0.65 ? ((u - 0.65) / 0.35) * 4.5 : 0;
      d.simSpeedCur = creep;
      d.speedCur = creep * ts;
      d.accelNorm = u > 0.55 ? 0.55 : 0;
      d.bankNorm = 0;

      if (d.timer <= 0) {
        if (!plan) { d.phase = 'idle'; d.stage = null; d.speedCur = 0; d.simSpeedCur = 0; break; }
        d.stage = plan.mode;
        d.fromId = plan.fromId;
        d.toId = plan.toId;
        d.payloadLoaded = plan.payloadLoaded;
        setupLeg(d, plan.from, plan.to, plan.mode === 'to_pickup' ? 17 : 20);
        d.phase = 'enroute';
        if (plan.order && plan.order.status !== 'in_flight') {
          plan.order.status = 'in_flight';
          query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [plan.order.id]).catch(reportStateWriteFailure);
        }
      }
      break;
    }

    case 'enroute':
    case 'returning': {
      if (d.phase === 'enroute' && d.stage === 'to_dest' && d.prog >= 1) {
        const order = state.orders.find((o) => o.id === d.orderId);
        if (order) void recordDelivery(d, order);
        break;
      }
      if (d.paused) {
        d.speedCur = (d.speedCur || 0) * Math.exp(-8 * dt);
        d.simSpeedCur = (d.simSpeedCur || 0) * Math.exp(-8 * dt);
        d.vz = 0;
        d.accelNorm = 0;
        d.bankNorm = 0;
        break;
      }
      if ((d.nfzVersion || 0) !== (state.nfzVersion || 0) && d.to) {
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.to, d.altEnd ?? 20, { allowStartInside: true, preserveAlt: true });
        if (d.detourActive) {
          pushAlert('info', 'NFZ_REROUTE', `${d.id} 自动避让重规划航线`, `检测到空域变更，已切换 ${d.waypoints.length} 点绕飞路径`, d.id, d.orderId || null, false);
        }
      }
      const legM = Math.max(1, d.legM || 1);
      const distDone = d.prog * legM;
      const distRem = Math.max(0, (1 - d.prog) * legM);
      const accelDist = Math.min(legM * 0.25, 110);
      const brakeDist = Math.min(legM * 0.28, 130);
      if (d.midAirReroute && distDone >= accelDist) d.midAirReroute = false;
      const fAcc = d.midAirReroute
        ? 1
        : distDone < accelDist
          ? 0.24 + 0.76 * smoothstep01(distDone / Math.max(1, accelDist))
          : 1;
      const fBrk = distRem < brakeDist ? 0.16 + 0.84 * smoothstep01(distRem / Math.max(1, brakeDist)) : 1;
      const ptPreview = legPoint(d, d.prog);
      const lookProgPreview = Math.min(1, d.prog + Math.min(0.035, 22 / legM));
      const lookPtPreview = legPoint(d, lookProgPreview);
      let fTurn = 1;
      if (d.midAirReroute && lookProgPreview > d.prog + 1e-5) {
        const tgtBrg0 = bearing(ptPreview.lat, ptPreview.lon, lookPtPreview.lat, lookPtPreview.lon);
        const errDeg = Math.abs((((tgtBrg0 - (d.heading || 0)) + 540) % 360) - 180);
        // 空中大角度改航时平滑减速压弯，避免猛刹后仰或横滑抖动
        fTurn = 0.42 + 0.58 * Math.max(0, Math.cos((errDeg * Math.PI) / 180));
      }
      const cruiseMps = getFleetCruiseMps();
      const targetSimSpeed = cruiseMps * Math.min(fAcc, fBrk) * fTurn;
      const prevSimSpeed = d.simSpeedCur || 0;
      const speedRate = d.midAirReroute ? 3.2 : 6.5;
      const curSimSpeed = prevSimSpeed + (targetSimSpeed - prevSimSpeed) * Math.min(1, scaled * speedRate);
      d.simSpeedCur = curSimSpeed;
      d.speedCur = curSimSpeed * ts;
      const rawAccel = ((targetSimSpeed - prevSimSpeed) / cruiseMps) * (d.midAirReroute ? 1.1 : 2.4)
        + (fBrk < 0.96 ? -(1 - fBrk) * 0.9 : fAcc < 0.96 ? (1 - fAcc) * 0.65 : 0);
      d.accelNorm = Math.max(-1, Math.min(1, rawAccel));
      d.bankNorm = 0;

      const stepM = curSimSpeed * scaled;
      const frac = legM > 1 ? stepM / legM : 1;
      d.prog = Math.min(1, d.prog + frac);
      d.battery = Math.max(0, d.battery - stepM * BATTERY_PER_M);

      const pt = legPoint(d, d.prog);
      const lookProg = Math.min(1, d.prog + Math.min(0.035, 22 / legM));
      const lookPt = legPoint(d, lookProg);
      if (lookProg > d.prog + 1e-5) {
        const tgtBrg = bearing(pt.lat, pt.lon, lookPt.lat, lookPt.lon);
        const turnRate = d.midAirReroute ? 150 : 220;
        d.heading = slewAngleDeg(d.heading, tgtBrg, turnRate * scaled);
      }
      const { lat, lon } = d;
      d.lon = pt.lon;
      d.lat = pt.lat;
      addMileage(d, lat, lon);
      const nextAlt = legAlt(d, d.prog);
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;
      const autoHitZone = pointInActiveNoFly(d.lat, d.lon);
      d.offRoute = !!autoHitZone;
      d.nfzZone = autoHitZone ? { id: autoHitZone.id, name: autoHitZone.name } : null;

      // 低电量自动返航：开启时留不够回程电量自动返航并弃单；关闭时仅告警由 B 岗人工决策
      if (d.phase === 'enroute') {
        const home = d.home;
        const distHome = haversine(d.lat, d.lon, home.lat, home.lon);
        const need = distHome * BATTERY_PER_M * 1.25 + 5;
        if (d.battery < need) {
          if (state.fleetPolicy?.autoLowBatteryReturn !== false) {
            d._lowBatWarned = false;
            d.toId = home.id;
            setupLeg(d, { lon: d.lon, lat: d.lat }, home, 22);
            d.phase = 'returning';
            d.stage = 'returning';
            // 弃单：订单退回池子并挂起，等人工改派
            if (d.orderId) {
              const o = state.orders.find((x) => x.id === d.orderId);
              if (o) {
                o.status = 'pending';
                o.hold = true;
                o.aborted = true;
                o.reason = '低电量弃单';
                query("UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('assigned','in_flight')", [o.id]).catch(reportStateWriteFailure);
              }
            }
            logEvent('low_battery', 2, d.id, {
              battery: Math.round(d.battery),
              need: Math.round(need),
              aborted: d.orderId,
            });
          } else if (!d._lowBatWarned) {
            d._lowBatWarned = true;
            pushAlert(
              'warn',
              'LOW_BATTERY_MANUAL',
              `${d.id} 低电量预警（自动返航已关）`,
              `当前电量 ${d.battery.toFixed(1)}% 低于回程安全需求 ${need.toFixed(1)}%，请 B 岗人工决定继续完单或下发返航`,
              d.id,
              d.orderId || null
            );
          }
        } else if (d._lowBatWarned && d.battery > need + 6) {
          d._lowBatWarned = false;
        }
      }

      if (d.prog >= 1) {
        if (d.phase === 'enroute' && d.stage === 'to_pickup') {
          // 抵达起运点柔和降高装货，准备飞往终点
          d.phase = 'loading';
          d.stage = 'to_dest';
          d.timer = 2.4;
        } else if (d.phase === 'enroute') {
          const order = state.orders.find((o) => o.id === d.orderId);
          if (order) void recordDelivery(d, order);
        } else {
          d.phase = 'landing';
          d.stage = null;
          d.landingAlt0 = Math.max(4, d.alt);
          d.landingDur = 4.2;
          d.timer = d.landingDur;
        }
      }
      break;
    }

    case 'delivering':
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-7 * scaled);
      d.accelNorm = 0;
      {
        const nextAlt = d.alt + (15 - d.alt) * Math.min(1, scaled * 3.5);
        d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
        d.alt = nextAlt;
      }
      if (d.timer <= 0) {
        const order = d.orderId ? state.orders.find((o) => o.id === d.orderId) : null;
        const destPort = (order && state.ports.get(order.to_port)) || state.ports.get(d.toId) || findNearestPort(d.lat, d.lon);
        transitionAfterDelivery(d, destPort);
      }
      break;

    case 'landing': {
      d.timer -= scaled;
      d.speedCur = (d.speedCur || 0) * Math.exp(-7 * dt);
      d.accelNorm = 0;
      const dur = d.landingDur || Math.max(1, (d.landingAlt0 || d.alt) / 25);
      const u = Math.max(0, Math.min(1, 1 - Math.max(0, d.timer) / dur));
      const alt0 = d.landingAlt0 ?? d.alt;
      const nextAlt = alt0 * (1 - smoothstep01(u));
      d.vz = (nextAlt - d.alt) / Math.max(dt, 0.02);
      d.alt = nextAlt;
      if (d.timer <= 0) {
        d.alt = 0;
        d.vz = 0;
        d.speedCur = 0;
        d.battery = Math.max(5, d.battery - 2);
        d.payloadLoaded = false;
        d.hatchLocked = true;
        if (d.taskId) {
          query('UPDATE task SET status=? WHERE id=?', ['done', d.taskId]).catch(reportStateWriteFailure);
          query('UPDATE drone SET total_flights = total_flights + 1, current_task_id = NULL WHERE id=? AND current_task_id=?',
            [d.id, d.taskId]).catch(reportStateWriteFailure);
          const prof = state.profiles.get(d.id);
          if (prof) {
            prof.totalFlights = (prof.totalFlights || 0) + 1;
            prof.batteryCycles = (prof.batteryCycles || 0) + 1;
            query('UPDATE drone_profile SET battery_cycles=? WHERE drone_id=?', [prof.batteryCycles, d.id]).catch(reportStateWriteFailure);
          }
          state.stats.completed++;
        }
        d.taskId = null;
        d.orderId = null;
        d.fromId = null;
        d.toId = null;
        d.from = null;
        d.to = null;
        if (d.landedAway) {
          d.phase = 'landed';
        } else if (d.parkPort && d.home && d.parkPort.id !== d.home.id) {
          if (shouldAutoReturnForBattery(d) || state.weatherMeltdown.active) {
            d.parkPort = d.home;
            d.toId = d.home.id;
            setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
            d.phase = 'returning';
            d.stage = 'returning';
          } else {
            d.lon = d.parkPort.lon;
            d.lat = d.parkPort.lat;
            d.phase = 'idle';
          }
        } else {
          d.parkPort = d.home;
          const autoChargeOn = state.fleetPolicy?.autoLowBatteryReturn !== false;
          const chargeCut = Math.max(50, Number(state.fleetPolicy?.lowBatteryThresholdPct ?? LOW_BATTERY_RETURN_PCT) + 15);
          d.phase = autoChargeOn && d.battery < chargeCut ? 'charging' : 'idle';
        }
        d.dirty = true;
      }
      break;
    }

    case 'landed':
      d.alt = 0;
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      break;

    case 'hovering':
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      break;

    case 'charging':
      d.parkPort = d.home;
      d.battery = Math.min(100, d.battery + CHARGE_PCT_PER_S * scaled);
      d.lon = d.home.lon;
      d.lat = d.home.lat;
      d.alt = 0;
      d.speedCur = 0;
      d.vz = 0;
      d.accelNorm = 0;
      if (d.battery >= 100) d.phase = 'idle';
      break;
  }
}

function checkOperationalTimers(now) {
  for (const o of state.orders) {
    if (o.status === 'awaiting_b') flagConfirmationTimeout(o, now);
    if (o.status === 'assigned' || o.status === 'in_flight') {
      const drone = state.drones.get(o.assignedDrone);
      const arrival = drone?.orderId === o.id && drone._arrival?.taskId === drone.taskId ? drone._arrival : null;
      flagDeliveryTimeout(o, arrival?.at.getTime() ?? now);
    }
  }
  if (state.weatherMeltdown.active && state.weatherMeltdown.landBatches.length) {
    const elapsedSec = Math.max(0, (now - state.weatherMeltdown.startedAt) / 1000);
    for (const b of state.weatherMeltdown.landBatches) {
      b.done = Math.min(b.total, Math.floor(elapsedSec / 6) + (b.total > 0 ? 1 : 0));
      b.remainSec = Math.max(0, (b.total - b.done) * 6);
    }
  }
  if (!state._lastOrphanCheck || now - state._lastOrphanCheck >= 5000) {
    state._lastOrphanCheck = now;
    if (!state.weatherMeltdown.active) {
      const busyPhases = new Set(['loading', 'takeoff', 'enroute', 'manual', 'awaiting_b', 'delivering']);
      const activeOrderIds = new Set(
        [...state.drones.values()]
          .filter((d) => d.orderId && busyPhases.has(d.phase))
          .map((d) => d.orderId)
      );
      for (const o of state.orders) {
        if (activeOrderIds.has(o.id)) {
          if (o._orphanSeenAt) delete o._orphanSeenAt;
          continue;
        }
        if ((o.status === 'assigned' || o.status === 'in_flight') && !o.hold) {
          if (!o._orphanSeenAt) {
            o._orphanSeenAt = now;
          } else if (now - o._orphanSeenAt >= 4000) {
            delete o._orphanSeenAt;
            for (const d of state.drones.values()) {
              if (d.orderId === o.id) {
                d.orderId = null;
                d.taskId = null;
                d.stage = null;
              }
            }
            o.status = 'pending';
            o.assignedDrone = null;
            o.reason = '异常脱管·自动重排队';
            query(
              'UPDATE delivery_order SET status=? WHERE id=? AND status IN (?,?)',
              ['pending', o.id, 'assigned', 'in_flight']
            ).catch(reportStateWriteFailure);
            pushAlert('warn', 'ORPHAN_RECOVER', `订单 ${o.id} 脱管自愈`, '执飞机体异常停滞，已自动恢复为待派单状态', null, o.id);
          }
        }
      }
    }
  }
}

// ---- 手动接管（带操控互斥锁 + 双摇杆连续矢量速度） ----
function manualControl(droneId, cmd) {
  const d = state.drones.get(droneId);
  if (!d) throw new AppError('机体不存在: ' + droneId, 404);
  if (d.phase === 'awaiting_b' || d._confirming || d._assigning) {
    throw dispatchConflict('接单安检完成后才能手动操控');
  }
  const holder = cmd.holder || 'B-default';

  const zeroManualTargets = () => {
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.manTargetFwd = 0;
    d.manTargetLat = 0;
    d.manTargetClimb = 0;
    d.manTargetYaw = 0;
    d.manFwd = 0;
    d.manLat = 0;
    d.manClimb = 0;
    d.manYawRate = 0;
    d.bankNorm = 0;
  };

  if (cmd.on === false) {
    if (d.manualHolder && d.manualHolder !== holder && !cmd.force) {
      throw new AppError(`机体正由席位 ${d.manualHolder} 接管`, 409);
    }
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    zeroManualTargets();

    // 若交还前该机仍携带有未完结订单，自动无缝恢复该航段继续执飞
    const activeOrder = d.orderId ? state.orders.find((o) => o.id === d.orderId) : null;
    if (activeOrder && activeOrder.status !== 'delivered' && activeOrder.status !== 'cancelled') {
      const targetPort = d.stage === 'to_pickup'
        ? state.ports.get(activeOrder.from_port)
        : state.ports.get(activeOrder.to_port);
      if (targetPort) {
        d.toId = targetPort.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, targetPort, d.stage === 'to_pickup' ? 17 : 20);
        d.phase = 'enroute';
        if (activeOrder.status !== 'in_flight') {
          activeOrder.status = 'in_flight';
          query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [activeOrder.id]).catch(reportStateWriteFailure);
        }
        logEvent('takeoff', 1, d.id, { cmd: 'manual_release_resume', holder, order: activeOrder.id });
        return { ok: true, manual: false, resumedOrder: activeOrder.id };
      }
    }

    if (d.alt > 2 && d.stage === 'returning' && d.home) {
      d.toId = d.home.id;
      setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
      d.phase = 'returning';
    } else {
      d.phase = d.alt > 2 ? 'hovering' : 'idle';
    }
    logEvent('takeoff', 1, d.id, { cmd: 'manual_release', holder });
    return { ok: true, manual: false };
  }

  if (cmd.on === true) {
    if (d.phase === 'charging' || d.phase === 'loading') throw new AppError('该机正在充电或装货，不能接管', 409);
    if (d.phase === 'fault') throw new AppError('该机处于故障状态，请先复位', 409);
    if (d.manual && d.manualHolder && d.manualHolder !== holder) {
      throw new AppError(`互斥锁保护：${d.id} 正由 ${d.manualHolder} 操控中`, 409);
    }
    d.manual = true;
    d.manualHolder = holder;
    d.phase = 'manual';
    zeroManualTargets();
    d.lastCmd = Date.now();
    logEvent('takeoff', 1, d.id, { cmd: 'manual_takeover', holder });
    return { ok: true, manual: true, holder };
  }

  if (!d.manual) return { ok: false, note: '未接管' };
  if (d.manualHolder && d.manualHolder !== holder) return { ok: false, note: '操控互斥锁占用' };
  if (Number.isFinite(cmd.heading) && cmd.yawRate == null) {
    d.heading = ((cmd.heading % 360) + 360) % 360;
  }
  const maxFwd = Math.max(9, getFleetCruiseMps());
  const maxLat = Math.max(7.5, Number((maxFwd * 0.85).toFixed(1)));
  const fwd = cmd.vz !== undefined ? Number(cmd.vz) : Number(cmd.speed || 0);
  const lat = cmd.vx !== undefined ? Number(cmd.vx) : 0;
  const clb = cmd.climb !== undefined ? Number(cmd.climb) : 0;
  const yaw = cmd.yawRate !== undefined ? Number(cmd.yawRate) : 0;
  d.manTargetFwd = Math.max(-maxLat, Math.min(maxFwd, Number.isFinite(fwd) ? fwd : 0));
  d.manTargetLat = Math.max(-maxLat, Math.min(maxLat, Number.isFinite(lat) ? lat : 0));
  d.manTargetClimb = Math.max(-6, Math.min(6, Number.isFinite(clb) ? clb : 0));
  d.manTargetYaw = Math.max(-120, Math.min(120, Number.isFinite(yaw) ? yaw : 0));
  d.speedCmd = d.manTargetFwd;
  d.climbCmd = d.manTargetClimb;
  d.lastCmd = Date.now();
  return { ok: true, manual: true };
}

// ---- 冲突检测：水平 < 50 m 且高度差 < 30 m ----
const conflictSeen = new Map();

function detectConflicts() {
  const flying = [...state.drones.values()].filter((d) => d.alt > 5);
  const list = [];
  for (let i = 0; i < flying.length; i++) {
    for (let j = i + 1; j < flying.length; j++) {
      const a = flying[i];
      const b = flying[j];
      const dist = haversine(a.lat, a.lon, b.lat, b.lon);
      const dv = Math.abs(a.alt - b.alt);
      if (dist < CONFLICT_H && dv < CONFLICT_V) {
        list.push({ a: a.id, b: b.id, dist: Math.round(dist), dv: Math.round(dv) });
      }
    }
  }

  for (const c of list) {
    const key = [c.a, c.b].sort().join('|');
    const last = conflictSeen.get(key) || 0;
    if (Date.now() - last > 30000) {
      conflictSeen.set(key, Date.now());
      logEvent('conflict', 3, c.a, { other: c.b, dist: c.dist });
    }
  }

  state.conflicts = list;
  return list;
}

// ---- 冲突处置：降高 / 侧向避让 / 悬停等待 ----
function resolveConflict(aId, bId, action) {
  const a = state.drones.get(aId);
  const b = state.drones.get(bId);
  if (!a || !b) throw new AppError('机体不存在', 404);

  const low = a.alt <= b.alt ? a : b;

  if (action === 'descend') {
    low.alt = Math.max(8, low.alt - 40);
    low.climbCmd = 0;
    logEvent('reroute', 2, low.id, { action: 'descend', reason: 'conflict', with: low === a ? b.id : a.id });
  } else if (action === 'avoid') {
    const mover = (a.prog || 0) >= (b.prog || 0) ? a : b;
    const rad = ((mover.heading || 0) * Math.PI) / 180;
    const perp = rad + Math.PI / 2;
    const m = 70;
    mover.lat += (m * Math.cos(perp)) / 110574;
    mover.lon += (m * Math.sin(perp)) / (111320 * Math.cos((mover.lat * Math.PI) / 180));
    logEvent('reroute', 2, mover.id, { action: 'avoid', reason: 'conflict' });
  } else if (action === 'hold') {
    for (const d of [a, b]) {
      d.speedCmd = 0;
      d.climbCmd = 0;
    }
    logEvent('delay', 1, a.id, { action: 'hold', reason: 'conflict' });
  } else {
    throw new AppError('未知处置动作: ' + action, 400);
  }

  detectConflicts();
  return { ok: true, action, conflicts: state.conflicts };
}

// ---- 演示用：把一架在飞的机电池打到 8%，触发低电量弃单 ----
function injectAbort() {
  const flying = [...state.drones.values()].filter((d) => d.phase === 'enroute');
  if (!flying.length) throw new AppError('当前没有在途的机，稍后再试', 409);
  const d = flying[0];
  d.battery = 8;
  return { ok: true, drone: d.id, order: d.orderId || null };
}

// ---- 演示用：注入一次近距离冲突（两架机悬停在同一片空域） ----
function injectConflict() {
  const ds = [...state.drones.values()].filter((d) => !['charging', 'loading', 'awaiting_b'].includes(d.phase)
    && !d._assigning && !d._confirming);
  if (ds.length < 2) throw new AppError('可用机体不足两架', 409);
  const [a, b] = ds;
  const base = state.ports.get('P04') || [...state.ports.values()][0];

  for (const d of [a, b]) {
    d.manual = true;
    d.phase = 'manual';
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.lastCmd = Date.now();
    d.alt = 60;
  }
  a.lon = base.lon;
  a.lat = base.lat;
  b.lon = base.lon + 0.00032; // ≈ 30 m 东
  b.lat = base.lat + 0.00009; // ≈ 10 m 北
  detectConflicts();
  return { ok: true, pair: [a.id, b.id] };
}

// ---- 地面指令：返航 / 原地降落 ----
async function droneCommand(droneId, cmd, opts = {}) {
  const d = state.drones.get(droneId);
  if (!d) throw new AppError('机体不存在: ' + droneId, 404);
  if (d._assigning && cmd !== 'estop') throw new AppError('机体正在接受调度', 409);
  if (d.phase === 'awaiting_b') {
    if (cmd === 'land') return { ok: true, note: '已在地面' };
    if (cmd !== 'return' && cmd !== 'estop') throw dispatchConflict('请先完成 B 岗安检');
  }

  if ((d.manual || d.phase === 'manual') && opts.source === 'C' && cmd !== 'estop') {
    throw new AppError(`互斥锁保护：${d.id} 正由 B岗驾驶中·锁定，平台无权抢控`, 409);
  }

  const clearManualState = () => {
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.manFwd = 0;
    d.manLat = 0;
    d.manClimb = 0;
    d.manYawRate = 0;
    d.manTargetFwd = 0;
    d.manTargetLat = 0;
    d.manTargetClimb = 0;
    d.manTargetYaw = 0;
    d.bankNorm = 0;
  };

  if (cmd === 'return') {
    const atHome = !d.parkPort || !d.home || d.parkPort.id === d.home.id;
    if ((d.phase === 'idle' && atHome) || d.phase === 'charging') {
      return { ok: true, note: '已在机巢' };
    }
    const waitingForB = d.phase === 'awaiting_b';
    clearManualState();
    const orphanedId = d.orderId;
    if (orphanedId) {
      d.orderId = null;
      d.taskId = null;
      const o = state.orders.find((x) => x.id === orphanedId);
      if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
        o.status = 'pending';
        o.hold = false;
        o.assignedDrone = null;
        o.reason = '返航撤单·重新排队';
        query(
          "UPDATE delivery_order SET status='pending', dispatch_hold=0 WHERE id=? AND status IN ('assigned','in_flight')",
          [orphanedId]
        ).catch(reportStateWriteFailure);
      }
    }
    if (waitingForB && d.alt <= 1) {
      d.phase = 'idle';
      d.stage = null;
      return { ok: true, phase: 'idle', note: '已撤回待安检任务' };
    }
    d.parkPort = d.home;
    d.toId = d.home.id;
    setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
    d.phase = 'returning';
    d.stage = 'returning';
    d.landedAway = false;
    logEvent('reroute', 1, d.id, { cmd: 'return' });
    return { ok: true, phase: 'returning' };
  }

  if (cmd === 'land') {
    if (d.phase === 'landing' || d.phase === 'landed' || d.alt <= 1) {
      clearManualState();
      if (d.alt <= 1) d.phase = 'idle';
      return { ok: true, note: '已在地面' };
    }
    clearManualState();
    d.phase = 'landing';
    d.landingAlt0 = Math.max(2, d.alt);
    d.landingDur = Math.max(1.5, d.alt / 18);
    d.timer = d.landingDur;
    d.landedAway = true;
    logEvent('landing', 3, d.id, { cmd: 'emergency_land' });
    return { ok: true, phase: 'landing' };
  }

  if (cmd === 'pause') {
    d.paused = true;
    d.speedCmd = 0;
    logEvent('delay', 1, d.id, { cmd: 'pause' });
    return { ok: true, phase: d.phase, note: '已暂停（空中悬停）' };
  }

  if (cmd === 'resume') {
    d.paused = false;
    logEvent('takeoff', 1, d.id, { cmd: 'resume' });
    return { ok: true, phase: d.phase, note: '已恢复飞行' };
  }

  if (cmd === 'estop') {
    const apart = d.alt;
    const orphanedId = d.orderId;
    if (orphanedId) {
      d.orderId = null;
      d.taskId = null;
      const o = state.orders.find((x) => x.id === orphanedId);
      if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
        o.status = 'pending';
        o.hold = false;
        o.assignedDrone = null;
        o.reason = '急停迫降·重新排队';
        query(
          "UPDATE delivery_order SET status='pending', dispatch_hold=0 WHERE id=? AND status IN ('assigned','in_flight')",
          [orphanedId]
        ).catch(reportStateWriteFailure);
      }
    }
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.paused = false;
    d.phase = 'landing';
    d.landingAlt0 = Math.max(2, apart);
    d.landingDur = Math.max(1.2, apart / 20);
    d.timer = d.landingDur;
    d.landedAway = true;
    logEvent('landing', 3, d.id, { cmd: 'emergency_stop' });
    return { ok: true, phase: 'landing', note: '紧急停止：原地降落' };
  }

  if (cmd === 'reset') {
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    d.paused = false;
    d.landedAway = false;
    d.speedCmd = 0;
    d.climbCmd = 0;
    d.alt = 0;
    d.phase = 'idle';
    d.stage = null;
    d.payloadLoaded = false;
    d.hatchLocked = true;
    d.taskId = null;
    d.orderId = null;
    d.fromId = null;
    d.toId = null;
    d.from = null;
    d.to = null;
    await query('UPDATE drone SET status=?, current_task_id=NULL WHERE id=?', ['idle', d.id]).catch(reportStateWriteFailure);
    logEvent('takeoff', 1, d.id, { cmd: 'fault_reset' });
    return { ok: true, phase: 'idle', note: '故障已复位，回到待命' };
  }

  if (cmd === 'reroute') {
    const requestedId = typeof opts?.toPort === 'string' ? opts.toPort.trim() : '';
    let target = null;
    if (requestedId) {
      target = state.ports.get(requestedId) || null;
      if (!target || target.role === 'standby') {
        throw new AppError(`目标航线站点不可用: ${requestedId}`, 400);
      }
      const distToTarget = haversine(d.lat, d.lon, target.lat, target.lon);
      if (distToTarget < 15 && d.alt <= 2 && d.phase === 'idle') {
        return { ok: true, phase: d.phase, toPort: target.id, toName: target.name, note: `已在 ${target.id} · ${target.name}` };
      }
      const plan = planSafePath({ lon: d.lon, lat: d.lat }, target, { allowStartInside: true });
      if (plan.blocked) {
        throw new AppError(`目标站点位于禁飞区(${plan.zone?.name || '禁飞空域'})`, 409);
      }
      if (!plan.ok) {
        throw new AppError('当前禁飞区阻断，无可行绕飞航线', 409);
      }
    } else {
      const ports = [...state.ports.values()].filter((p) => p.role !== 'standby' && p.id !== d.toId);
      const reachable = ports.filter((p) => {
        const plan = planSafePath({ lon: d.lon, lat: d.lat }, p, { allowStartInside: true });
        return plan.ok && !plan.blocked;
      });
      const pool = reachable.length ? reachable : ports;
      target = pool[Math.floor(Math.random() * pool.length)] || null;
      if (!target) throw new AppError('无可切换航线', 409);
    }
    const nearPort = findNearestPort(d.lat, d.lon);
    const fromPortId = nearPort?.id || d.fromId || d.home?.id || null;
    const wasAirborne = d.alt > 4 && (d.phase === 'enroute' || d.phase === 'returning' || d.phase === 'hovering' || d.phase === 'takeoff');
    d.fromId = fromPortId;
    d.toId = target.id;
    d.parkPort = target;
    d.landedAway = false;
    d.paused = false;
    d.midAirReroute = wasAirborne;
    setupLeg(d, { lon: d.lon, lat: d.lat }, target, 22, { allowStartInside: true, preserveAlt: wasAirborne });
    const nextWp = d.waypoints?.[1] || target;
    if (!wasAirborne) {
      d.heading = bearing(d.lat, d.lon, nextWp.lat, nextWp.lon);
    }
    if (d.phase !== 'manual') {
      d.phase = 'returning';
      d.stage = 'returning';
    }
    logEvent('reroute', 1, d.id, {
      cmd: 'switch_route',
      from: fromPortId,
      to: target.id,
      toName: target.name,
      detour: Boolean(d.detourActive),
    });
    return {
      ok: true,
      phase: d.phase,
      toPort: target.id,
      toName: target.name,
      legM: Math.round(d.legM || 0),
      detourActive: Boolean(d.detourActive),
      note: `航线已切换至 ${target.id} · ${target.name}`,
    };
  }

  throw new AppError('未知指令: ' + cmd, 400);
}

// ---- 运力爽约：注入单机故障 + 3 秒内自动启用预备机体补派 ----
async function injectFault(droneId) {
  let d = droneId ? state.drones.get(droneId) : null;
  if (droneId && !d) throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
  if (!d) {
    d = [...state.drones.values()].find((x) => x.phase === 'enroute' || x.phase === 'loading' || x.phase === 'takeoff') ||
        [...state.drones.values()][0];
  }
  if (!d) throw new AppError('无可用测试机体', 409);
  if (d.phase === 'fault' || d._faulting) return { ok: true, faultDrone: d.id, alreadyFaulted: true };
  const orphanedId = d.orderId;
  const title = `机体 ${d.id} 突发故障离线`;
  const detail = orphanedId ? `关联订单 ${orphanedId} 将在 3s 内自动从预备队列补派` : '已锁定为故障停运状态，等待维修复位';
  d._faulting = true;
  try {
    await transaction(async (tx) => {
      await tx("UPDATE drone SET status='fault', current_task_id=NULL WHERE id=?", [d.id]);
      await tx('INSERT INTO event_log (ts,drone_id,task_id,kind,severity,payload) VALUES (?,?,?,?,?,?)', [
        new Date(), d.id, d.taskId, 'drone_fault', 3, JSON.stringify({ title, detail, orderId: orphanedId }),
      ]);
    });
  } finally {
    delete d._faulting;
  }
  d.phase = 'fault';
  d.manual = false;
  d.manualHolder = null;
  d.speedCmd = 0;
  d.orderId = null;
  d.taskId = null;
  pushAlert('critical', 'DRONE_FAULT', title, detail, d.id, orphanedId, false);

  if (orphanedId) {
    const o = state.orders.find((x) => x.id === orphanedId);
    if (o && ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
      o.status = 'pending';
      o.hold = true;
      o.assignedDrone = null;
      o.reason = '原机故障·自动补派中';
      query(
        "UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('assigned','in_flight')",
        [orphanedId]
      ).catch(reportStateWriteFailure);
      const recovery = delay(2200).then(async () => {
        try {
          const r = await redispatch(orphanedId);
          pushAlert('info', 'AUTO_RECOVER', `订单 ${orphanedId} 已在 2.2s 完成备选补派`, `由预备运力 ${r.drone} 自动接管航线继续执飞`, r.drone, orphanedId);
          await invalidateReports();
        } catch (e) {
          o.reason = '补派挂起·待运力空闲撮合';
          if (o.status === 'pending') await updatePendingControl(o, { hold: false }).catch(reportStateWriteFailure);
          pushAlert('warn', 'AUTO_RECOVER_FAIL', `订单 ${orphanedId} 补派挂起`, e.message, null, orphanedId);
        }
      }).catch(reportStateWriteFailure).finally(() => pendingRecoveries.delete(recovery));
      pendingRecoveries.add(recovery);
    }
  }
  return { ok: true, faultDrone: d.id, orphanedOrder: orphanedId || null };
}

// ---- 气象突变熔断：全场停飞返航 + 吊运转陆运 / 农飞顺延 ----
async function setWeatherMeltdown(active, reason = '阵风 8 级超限 · 短时强对流预警') {
  state.weatherMeltdown.active = !!active;
  state.weatherMeltdown.reason = active ? reason : '';
  if (!active) {
    state.weatherMeltdown.landBatches = [];
    for (const o of state.orders) {
      if (o.status === 'weather_postponed') {
        o.status = 'pending';
        o.hold = o.confirmStatus !== 'confirmed';
        o.reason = null;
        await query(
          "UPDATE delivery_order SET dispatch_hold=? WHERE id=? AND status='pending'",
          [Number(o.hold), o.id]
        ).catch(reportStateWriteFailure);
      }
    }
    pushAlert('info', 'WEATHER_CLEAR', '气象预警解除 · 恢复低空通航', '运力池已重新开放撮合派单');
    return { ok: true, active: false };
  }

  state.weatherMeltdown.startedAt = Date.now();
  let recalled = 0;
  for (const d of state.drones.values()) {
    if (d.phase === 'enroute' || d.phase === 'takeoff' || d.phase === 'loading' || d.phase === 'awaiting_b') {
      if (d.alt > 2) {
        d.toId = d.home.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
        d.phase = 'returning';
        d.stage = 'returning';
      } else {
        d.phase = 'idle';
        d.stage = null;
      }
      d.orderId = null;
      d.taskId = null;
      recalled++;
    }
  }

  const liftAffected = [];
  const agriAffected = [];
  for (const o of state.orders) {
    if (['pending', 'assigned', 'in_flight', 'awaiting_b'].includes(o.status)) {
      const svc = o.extra?.serviceType || 'lift';
      o.assignedDrone = null;
      if (svc === 'lift') {
        o.status = 'land_transfer';
        o.landBatch = '班线01 · 立即转运';
        liftAffected.push(o.id);
        await query(
          "UPDATE delivery_order SET status='cancelled' WHERE id=? AND status IN ('pending','assigned','in_flight')",
          [o.id]
        ).catch(reportStateWriteFailure);
      } else {
        o.status = 'weather_postponed';
        o.reason = '气象顺延·待复飞改期';
        agriAffected.push(o.id);
        await query(
          "UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('pending','assigned','in_flight')",
          [o.id]
        ).catch(reportStateWriteFailure);
      }
      o.hold = true;
    }
  }
  state.weatherMeltdown.totalAffected = liftAffected.length + agriAffected.length;
  state.weatherMeltdown.landBatches = liftAffected.length
    ? [{ batchNo: '村镇接驳班线 01', departText: '立即转运', total: liftAffected.length, done: 0, remainSec: liftAffected.length * 6, orders: liftAffected }]
    : [];

  pushAlert(
    'critical',
    'WEATHER_MELTDOWN',
    '气象熔断 · 全部低空任务停飞',
    `已安全召回 ${recalled} 架机；${liftAffected.length} 单吊运转为陆运接驳，${agriAffected.length} 单农飞自动顺延`,
    null,
    null
  );
  return { ok: true, active: true, recalled, liftAffected: liftAffected.length, agriAffected: agriAffected.length };
}

function setFleetPolicy(patch = {}) {
  const cur = state.fleetPolicy;
  if (patch.autoLowBatteryReturn !== undefined) {
    cur.autoLowBatteryReturn = Boolean(patch.autoLowBatteryReturn);
    if (cur.autoLowBatteryReturn) {
      for (const d of state.drones.values()) d._lowBatWarned = false;
    }
  }
  if (patch.lowBatteryThresholdPct !== undefined) {
    const pct = Number(patch.lowBatteryThresholdPct);
    if (![20, 30, 40].includes(pct)) throw new AppError('低电返航阈值仅支持 20% / 30% / 40%');
    cur.lowBatteryThresholdPct = pct;
  }
  if (patch.returnHomeAfterDelivery !== undefined) {
    cur.returnHomeAfterDelivery = Boolean(patch.returnHomeAfterDelivery);
  }
  if (patch.cruiseSpeedMode !== undefined) {
    if (!SPEED_MODE_MPS[patch.cruiseSpeedMode]) throw new AppError('巡航速度档仅支持 eco / standard / fast');
    cur.cruiseSpeedMode = patch.cruiseSpeedMode;
  }
  const cruiseMps = getFleetCruiseMps();
  logEvent('fleet_policy', 1, null, { ...cur, cruiseMps }, null);
  return { ok: true, fleetPolicy: { ...cur }, cruiseMps };
}

async function fleetBatchCommand(action) {
  const affected = [];
  if (action === 'pause_all') {
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || d.paused) continue;
      if (['enroute', 'returning', 'takeoff'].includes(d.phase)) {
        await droneCommand(d.id, 'pause', { source: 'B' });
        affected.push(d.id);
      }
    }
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: affected.length ? `已下发全员悬停（${affected.length} 架在飞机体已暂停）` : '当前无在飞可悬停机体',
    };
  }
  if (action === 'resume_all') {
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || !d.paused) continue;
      await droneCommand(d.id, 'resume', { source: 'B' });
      affected.push(d.id);
    }
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: affected.length ? `已恢复飞行（${affected.length} 架悬停机体继续作业）` : '当前无已暂停悬停机体',
    };
  }
  if (action === 'return_all') {
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || d.phase === 'fault') continue;
      const airborne = ['enroute', 'takeoff', 'hovering', 'loading', 'awaiting_b'].includes(d.phase) && d.phase !== 'returning';
      const parkedAway = d.phase === 'idle' && d.parkPort && d.home && d.parkPort.id !== d.home.id;
      if (airborne) {
        await droneCommand(d.id, 'return', { source: 'B' });
        affected.push(d.id);
      } else if (parkedAway) {
        d.parkPort = d.home;
        d.toId = d.home.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
        d.phase = 'returning';
        d.stage = 'returning';
        d.dirty = true;
        logEvent('reroute', 1, d.id, { cmd: 'return_all_away' });
        affected.push(d.id);
      }
    }
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: affected.length ? `已下发全员返航（召回 ${affected.length} 架机体回母巢）` : '全部机体已在母巢待命或返航中',
    };
  }
  if (action === 'charge_low') {
    const cut = Math.max(Number(state.fleetPolicy?.lowBatteryThresholdPct ?? LOW_BATTERY_RETURN_PCT) + 15, 60);
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || d.phase !== 'idle') continue;
      if (d.battery >= cut) continue;
      const atHome = !d.parkPort || !d.home || d.parkPort.id === d.home.id;
      if (atHome) {
        d.phase = 'charging';
        d.dirty = true;
        affected.push(d.id);
      } else if (d.home) {
        d.parkPort = d.home;
        d.toId = d.home.id;
        setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
        d.phase = 'returning';
        d.stage = 'returning';
        d.dirty = true;
        affected.push(d.id);
      }
    }
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: affected.length ? `已调度 ${affected.length} 架低电待命机回巢/开始充电（<${cut}%）` : `暂无电量低于 ${cut}% 的待命机体`,
    };
  }
  if (action === 'reset_faults') {
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual') continue;
      if (d.phase === 'fault' || d.phase === 'landed') {
        await droneCommand(d.id, 'reset', { source: 'B' });
        affected.push(d.id);
      }
    }
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: affected.length ? `已完成 ${affected.length} 架故障/备降机体自检复位` : '当前无故障或外场备降机体',
    };
  }
  throw new AppError(`未知机队群控指令: ${action}`);
}

module.exports = {
  recordDelivery,
  addMileage,
  step,
  checkOperationalTimers,
  manualControl,
  detectConflicts,
  resolveConflict,
  injectAbort,
  injectConflict,
  droneCommand,
  injectFault,
  setWeatherMeltdown,
  setFleetPolicy,
  fleetBatchCommand,
  drainPendingRecoveries,
};
