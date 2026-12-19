const { randomUUID } = require('node:crypto');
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
const { dispatchNextChainedOrder } = require('./merge_engine');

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
  const stop = d.loadedStops?.shift();
  if (stop) {
    const next = state.orders.find(o=>o.id===stop.orderId);
    const target = state.ports.get(next.to_port);
    const previous = d.taskId;
    Object.assign(d,{taskId:stop.taskId, persistedTaskId:stop.taskId, orderId:next.id, fromId:destPort.id,
      toId:target.id, payloadLoaded:true, hatchLocked:true, stage:'to_dest', phase:'enroute'});
    next.status='in_flight';
    setupLeg(d, {lon:d.lon,lat:d.lat}, target, 20);
    query("UPDATE task t JOIN drone d ON d.id=t.drone_id SET t.status='done',d.current_task_id=? WHERE t.id=? AND d.current_task_id=?", [stop.taskId,previous,previous]).catch(reportStateWriteFailure);
    query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'",[next.id]).catch(reportStateWriteFailure);
    return;
  }
  d.mergeIds = [];
  d.payloadLoaded = false;
  d.hatchLocked = true;
  if (Array.isArray(d.chainedOrders) && d.chainedOrders.length > 0 && !state.weatherMeltdown.active) {
    d.parkPort = destPort || d.parkPort || d.home;
    d.landedAway = false;
    d.from = null;
    d.to = null;
    d.toId = d.parkPort?.id || null;
    d.stage = 'chain_handoff';
    d.landingAlt0 = Math.max(0.5, d.alt);
    d.landingDur = d.alt > 2 ? Math.max(2.2, d.alt * 0.14) : 0.4;
    d.timer = d.landingDur;
    d.phase = 'landing';
    return;
  }
  if (d.dispatchMode !== 'auto' && state.fleetPolicy?.manualTakeoffGate && !state.weatherMeltdown.active && destPort) {
    d.parkPort = destPort;
    d.landedAway = false;
    d.from = null;
    d.to = null;
    d.toId = destPort.id;
    d.stage = 'unloaded_wait';
    d._awaitReturnAfterLanding = true;
    d.landingAlt0 = Math.max(0.5, d.alt);
    d.landingDur = d.alt > 2 ? Math.max(6.8, d.alt * 0.38) : 0.6;
    d.timer = d.landingDur;
    d.phase = 'landing';
    pushAlert(
      'info',
      'AWAITING_RETURN_CMD',
      `${d.id} 已送达卸货 · 待 D 岗下达返航指令`,
      `已降落于「${destPort.name}」完成卸货，请 D 岗确认现场安全后下达返航或就地待命指令`,
      d.id,
      d.orderId || null,
      false
    );
    return;
  }
  if (shouldAutoReturnForBattery(d) || state.weatherMeltdown.active || !destPort) {
    const back = d.home;
    d.parkPort = back;
    d.landedAway = false;
    d.toId = back.id;
    setupLeg(d, { lon: d.lon, lat: d.lat }, back, 22);
    d.speedCur = 2.0;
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
  d.landingDur = d.alt > 2 ? Math.max(6.8, d.alt * 0.38) : 0.5;
  d.timer = d.landingDur;
  d.phase = 'landing';
}

async function recordDelivery(d, order) {
  if (!d.taskId || d._recordingArrival || (d._arrivalRetryAt || 0) > Date.now()) return;
  const taskId = d.taskId;
  const wasManual = d.phase === 'manual';
  if (d._arrival?.taskId !== taskId) d._arrival = { taskId, at: new Date() };
  const arrivedAt = d._arrival.at;
  const arrival = Promise.withResolvers();
  d._recordingArrival = arrival.promise;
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
        `D岗手动送达已回单：${d.id}`,
        `订单 ${order.id} 已送达「${destPort?.name || order.to_port}」并完成回单，已自动交还控制权${d.phase === 'returning' ? '并低电返航充电' : '，就地待命接单'}。`,
        d.id,
        order.id,
        false
      );
    }
    logEvent('landing', 1, d.id, { phase: 'delivered', orderId: order.id, manual: wasManual }, taskId);
    if (updated.affectedRows) {
      if (!d.loadedStops?.length && state.droneYearSorties instanceof Map) {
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
    arrival.resolve();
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

function beginTakeoff(d) {
  d.phase = 'takeoff';
  d.takeoffAlt0 = d.alt || 0;
  d.takeoffAlt1 = 30;
  d.takeoffDur = d.stage === 'to_dest' && d.takeoffAlt0 > 4 ? 3.2 : 5.2;
  d.timer = d.takeoffDur;
  d.paused = false;
}

function markLoadedStopsInFlight(d) {
  const stops = d.loadedStops || [];
  if (!stops.length) return;
  const ids = stops.map(stop => stop.orderId);
  for (const member of state.orders) {
    if (ids.includes(member.id) && member.status === 'assigned') member.status = 'in_flight';
  }
  query("UPDATE delivery_order SET status='in_flight' WHERE status='assigned' AND id IN (" +
    ids.map(() => '?').join(',') + ")", ids).catch(reportStateWriteFailure);
}

// Interrupted multi-stop flights release the remaining orders for manual review.
function releaseRemainingStops(d){
  const stops=d.loadedStops||[];
  d.mergeIds=[];
  d.extraPickups=[];
  d.loadedStops=[];
  for(const stop of stops){
    const member=state.orders.find(o=>o.id===stop.orderId);
    if(member&&['assigned','in_flight'].includes(member.status)){
      Object.assign(member,{status:'pending',hold:true,assignedDrone:null,reason:'拼载中断，待复核'});
      query("UPDATE delivery_order SET status='pending',dispatch_hold=1 WHERE id=? AND status IN ('assigned','in_flight')",[member.id]).catch(reportStateWriteFailure);
    }
    query("UPDATE task SET status='aborted' WHERE id=? AND status='assigned'",[stop.taskId]).catch(reportStateWriteFailure);
  }
}

function step(d, dt) {
  if(d.mergeIds?.length&&(!d.orderId||['idle','landing','returning','fault','landed'].includes(d.phase)))releaseRemainingStops(d);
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

      // D 岗手动操控订单履约闭环：飞抵取货点低空自动装货，飞抵送达点低空自动签收回单并交还控制权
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
                `D岗手动取货完成：${d.id}`,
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
    case 'awaiting_takeoff':
    case 'awaiting_return':
    case 'fault':
      if (
        d.phase === 'idle' ||
        d.phase === 'awaiting_b' ||
        d.phase === 'awaiting_takeoff' ||
        d.phase === 'awaiting_return'
      ) {
        const anchor = d.parkPort || d.home;
        if (anchor && d.alt <= 1) {
          d.lon = anchor.lon;
          d.lat = anchor.lat;
        }
        d.alt = 0;
      }
      if (d.phase === 'fault') {
        d.alt = Math.max(0, d.alt - 12 * scaled);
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
      if (d.timer <= 0 && !state.weatherMeltdown.active) {
        if (d.dispatchMode !== 'auto' && state.fleetPolicy?.manualTakeoffGate) {
          d.phase = 'awaiting_takeoff';
          d.stage = d.stage || 'loading_cargo';
          d.alt = 0;
          d.vz = 0;
          const toPickup = d.stage === 'to_pickup';
          pushAlert(
            'info',
            'AWAITING_TAKEOFF_CMD',
            `${d.id} ${toPickup ? '准备前往取货点' : '装货就绪'} · 待 D 岗起飞放行`,
            `订单 ${d.orderId || '当前任务'} 已就位，请 D 岗${toPickup ? '确认起飞条件' : '核验装货'}后下达起飞指令`,
            d.id,
            d.orderId || null,
            false
          );
          break;
        }
        beginTakeoff(d);
      }
      break;

    case 'takeoff': {
      if (d.paused) {
        d.speedCur = 0;
        d.simSpeedCur = 0;
        d.vz = 0;
        d.accelNorm = 0;
        d.bankNorm = 0;
        break;
      }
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
        if (plan.mode==='to_dest' && d.extraPickups?.length) {
          d.toId=d.extraPickups.shift();
          d.stage='merge_pickup';
          setupLeg(d,plan.from,state.ports.get(d.toId),17);
        } else setupLeg(d, plan.from, plan.to, plan.mode === 'to_pickup' ? 17 : 20);
        d.phase = 'enroute';
        if (d.payloadLoaded && d.stage === 'to_dest') markLoadedStopsInFlight(d);
        if (plan.order && plan.order.status !== 'in_flight') {
          plan.order.status = 'in_flight';
          query("UPDATE delivery_order SET status='in_flight' WHERE id=? AND status='assigned'", [plan.order.id]).catch(reportStateWriteFailure);
        }
      }
      break;
    }

    case 'enroute':
    case 'returning': {
      if (!d.paused && d.phase === 'enroute' && d.stage === 'to_dest' && d.prog >= 1) {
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
      const isReturning = d.phase === 'returning';
      const accelDist = Math.min(legM * 0.25, 110);
      const brakeDist = isReturning ? Math.min(legM * 0.36, 175) : Math.min(legM * 0.28, 130);
      if (d.midAirReroute && distDone >= accelDist) d.midAirReroute = false;
      const fAcc = d.midAirReroute
        ? 1
        : distDone < accelDist
          ? 0.24 + 0.76 * smoothstep01(distDone / Math.max(1, accelDist))
          : 1;
      const fBrk = distRem < brakeDist ? (isReturning ? 0.12 : 0.16) + (isReturning ? 0.88 : 0.84) * smoothstep01(distRem / Math.max(1, brakeDist)) : 1;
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
      const baseCruiseMps = getFleetCruiseMps();
      const cruiseMps = isReturning ? Math.max(4.5, baseCruiseMps * 0.62) : baseCruiseMps;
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

      // 低电量自动返航：开启时留不够回程电量自动返航并弃单；关闭时仅告警由 D 岗人工决策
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
            // 弃单：订单退回池子并挂起，同时中止当前任务，避免落地时误标为 done 或累加完成架次
            const abortedOrderId = d.orderId;
            const abortedTaskId = d.taskId;
            d.orderId = null;
            d.taskId = null;
            if (abortedOrderId) {
              const o = state.orders.find((x) => x.id === abortedOrderId);
              if (o) {
                o.status = 'pending';
                o.hold = true;
                o.aborted = true;
                o.assignedDrone = null;
                o.reason = '低电量弃单';
                query("UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('assigned','in_flight')", [o.id]).catch(reportStateWriteFailure);
              }
            }
            if (abortedTaskId) {
              query(
                `UPDATE drone d JOIN task t ON t.id=d.current_task_id AND t.drone_id=d.id
                 SET d.current_task_id=NULL, t.status='aborted'
                 WHERE d.id=? AND t.id=? AND t.status IN ('assigned','takeoff','enroute','returning')`,
                [d.id, abortedTaskId]
              ).then(({ affectedRows }) => {
                if (affectedRows && d.persistedTaskId === abortedTaskId) d.persistedTaskId = null;
              }).catch(reportStateWriteFailure);
            }
            logEvent('low_battery', 2, d.id, {
              battery: Math.round(d.battery),
              need: Math.round(need),
              aborted: abortedOrderId,
            });
          } else if (!d._lowBatWarned) {
            d._lowBatWarned = true;
            pushAlert(
              'warn',
              'LOW_BATTERY_MANUAL',
              `${d.id} 低电量预警（自动返航已关）`,
              `当前电量 ${d.battery.toFixed(1)}% 低于回程安全需求 ${need.toFixed(1)}%，请 D 岗人工决定继续完单或下发返航`,
              d.id,
              d.orderId || null
            );
          }
        } else if (d._lowBatWarned && d.battery > need + 6) {
          d._lowBatWarned = false;
        }
      }

      if (d.prog >= 1) {
        if (d.phase==='enroute' && d.stage==='merge_pickup') {
          d.fromId=d.toId;
          d.toId=state.orders.find(o=>o.id===d.orderId).to_port;
          d.stage='to_dest';
          markLoadedStopsInFlight(d);
          setupLeg(d,{lon:d.lon,lat:d.lat},state.ports.get(d.toId),20);
        } else if (d.phase === 'enroute' && d.stage === 'to_pickup') {
          // 抵达起运点柔和降高装货，准备飞往终点
          d.parkPort = state.ports.get(d.toId) || d.parkPort;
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
          d.landingDur = Math.max(7.2, d.landingAlt0 * 0.38);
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
        if (d._faultLandingIncidentId) {
          const inc = state.faultIncidents.find((x) => x.id === d._faultLandingIncidentId);
          delete d._faultLandingIncidentId;
          d.phase = 'landed';
          d.landedAway = true;
          if (inc && inc.step === 'b_returning') {
            inc.step = 'b_landed';
            inc.landedAt = Date.now();
            pushAlert(
              'warn',
              'FAULT_RTB_LANDED',
              `${d.id} 已就近迫降落地 · 请 D 岗断电冷却并导出日志`,
              `已安全降落于「${inc.nearestPortName}」，请依次执行断电冷却、导出飞行日志并确认检修冻结`,
              d.id,
              inc.orderId || null,
              false
            );
          }
        } else if (Array.isArray(d.chainedOrders) && d.chainedOrders.length > 0 && !state.weatherMeltdown.active && !d.faultFrozen && !d.maintenanceFrozen) {
          d.phase = 'idle';
          d.stage = null;
          if (d.parkPort) {
            d.lon = d.parkPort.lon;
            d.lat = d.parkPort.lat;
          }
          void dispatchNextChainedOrder(d);
        } else if (d._awaitReturnAfterLanding) {
          delete d._awaitReturnAfterLanding;
          d.phase = 'awaiting_return';
          d.stage = 'unloaded_wait';
          if (d.parkPort) {
            d.lon = d.parkPort.lon;
            d.lat = d.parkPort.lat;
          }
        } else if (d.landedAway) {
          d.phase = 'landed';
        } else if (d.parkPort && d.home && d.parkPort.id !== d.home.id) {
          // 气象熔断期间就近备降落地后必须原地停机待命，严禁重新拉起顶风飞回母港
          if (!state.weatherMeltdown.active && shouldAutoReturnForBattery(d)) {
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
  if (state.weatherMeltdown.active && state.weatherMeltdown.stage === 'published' && state.weatherMeltdown.landBatches.length) {
    const elapsedSec = Math.max(0, (now - state.weatherMeltdown.publishedAt) / 1000);
    for (const b of state.weatherMeltdown.landBatches) {
      b.done = Math.min(b.total, Math.floor(elapsedSec / 6) + (b.total > 0 ? 1 : 0));
      b.remainSec = Math.max(0, (b.total - b.done) * 6);
    }
  }
  if (!state._lastOrphanCheck || now - state._lastOrphanCheck >= 5000) {
    state._lastOrphanCheck = now;
    if (!state.weatherMeltdown.active) {
      const busyPhases = new Set(['loading', 'takeoff', 'enroute', 'manual', 'awaiting_b', 'awaiting_takeoff', 'delivering']);
      const activeOrderIds = new Set(
        [...state.drones.values()]
          .filter((d) => d.orderId && busyPhases.has(d.phase))
          .flatMap(d=>[d.orderId,...(d.loadedStops||[]).map(stop=>stop.orderId)])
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
  if (state.weatherMeltdown.active) {
    if (cmd.on === false && !d.manual) return { ok: true, manual: false };
    throw dispatchConflict('当前处于气象熔断状态，已停止手动操控');
  }
  if (d.faultIncidentId || d.faultFrozen || d.maintenanceFrozen || d.phase === 'fault') {
    throw dispatchConflict('故障处置或检修期间不能手动接管');
  }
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
      // 自动同步空域冲突提醒至 D 岗告警横幅（防重复刷屏）
      if (!state.bConflictNotices.some((n) => n.key === key && Date.now() - n.ts < 30000)) {
        state.bConflictNotices.unshift({
          id: 'CNF-' + String(Date.now()).slice(-6),
          key,
          a: c.a,
          b: c.b,
          dist: c.dist,
          dv: c.dv,
          pushedBy: '系统自动监测',
          ts: Date.now(),
        });
        if (state.bConflictNotices.length > 8) state.bConflictNotices.pop();
      }
    }
  }

  state.conflicts = list;
  return list;
}

function pushConflictToB(aId, bId) {
  const a = state.drones.get(aId);
  const b = state.drones.get(bId);
  const dist = a && b ? Math.round(haversine(a.lat, a.lon, b.lat, b.lon)) : 35;
  const dv = a && b ? Math.round(Math.abs((a.alt || 0) - (b.alt || 0))) : 10;
  const key = [aId, bId].sort().join('|');
  state.bConflictNotices = state.bConflictNotices.filter((n) => n.key !== key);
  const notice = {
    id: 'CNF-' + String(Date.now()).slice(-6),
    key,
    a: aId,
    b: bId,
    dist,
    dv,
    pushedBy: 'C岗调度员',
    ts: Date.now(),
  };
  state.bConflictNotices.unshift(notice);
  if (state.bConflictNotices.length > 8) state.bConflictNotices.pop();
  pushAlert(
    'critical',
    'CONFLICT_PUSH_B',
    `C 岗推送空域冲突告警：${aId} ↔ ${bId}`,
    `水平间隔 ${dist}m · 高度差 ${dv}m，请 D 岗立即介入降高分离或接管避让`,
    aId,
    a?.orderId || b?.orderId || null
  );
  return { ok: true, notice };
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

function faultBlocksResume(d) {
  // A frozen delivery stays stopped. An established return leg can still be resumed.
  return d.phase === 'fault' || d.maintenanceFrozen
    || (d.phase !== 'returning' && (d.faultFrozen || d.faultIncidentId));
}

// ---- 地面指令：返航 / 原地降落 ----
async function droneCommand(droneId, cmd, opts = {}) {
  const d = state.drones.get(droneId);
  if (!d) throw new AppError('机体不存在: ' + droneId, 404);
  if (d.faultIncidentId && !d.maintenanceFrozen && !['pause', 'resume', 'estop'].includes(cmd)) {
    throw dispatchConflict('请先完成故障处置流程');
  }
  if (cmd === 'reset' && !['fault', 'landed'].includes(d.phase)) {
    throw dispatchConflict('仅可复位已落地或已检修冻结的机体');
  }
  if (cmd === 'takeoff' && state.weatherMeltdown.active) {
    throw dispatchConflict('当前处于气象熔断状态，禁止起飞');
  }
  if (d._assigning && cmd !== 'estop') throw new AppError('机体正在接受调度', 409);
  if (d.phase === 'awaiting_b') {
    if (cmd === 'land') return { ok: true, note: '已在地面' };
    if (cmd !== 'return' && cmd !== 'estop') throw dispatchConflict('请先完成 D 岗安检');
  }

  if ((d.manual || d.phase === 'manual') && opts.source === 'C' && cmd !== 'estop') {
    throw new AppError(`互斥锁保护：${d.id} 正由 D岗驾驶中·锁定，平台无权抢控`, 409);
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

  if (cmd === 'takeoff') {
    if (d.phase !== 'awaiting_takeoff' && d.phase !== 'loading') {
      throw new AppError(`${d.id} 当前不处于装货待起飞状态`, 409);
    }
    beginTakeoff(d);
    logEvent('takeoff', 1, d.id, { cmd: 'b_manual_takeoff', orderId: d.orderId || null });
    return { ok: true, phase: 'takeoff', note: `${d.id} 已收到起飞指令，正在平稳升空` };
  }

  if (cmd === 'standby_here') {
    if (d.phase !== 'awaiting_return') {
      throw new AppError(`${d.id} 当前不处于卸货待返航状态`, 409);
    }
    d.phase = 'idle';
    d.stage = null;
    d.dirty = true;
    logEvent('landing', 1, d.id, { cmd: 'b_standby_here', port: d.parkPort?.id || null });
    return { ok: true, phase: 'idle', note: `${d.id} 已切换为本站就地待命` };
  }

  if (cmd === 'return') {
    if (d.phase === 'awaiting_return') {
      const back = d.home;
      if (!back || (d.parkPort && d.parkPort.id === back.id)) {
        d.phase = 'idle';
        d.stage = null;
        return { ok: true, phase: 'idle', note: `${d.id} 已在母巢，已转入待命` };
      }
      d.parkPort = back;
      d.toId = back.id;
      setupLeg(d, { lon: d.lon, lat: d.lat }, back, 22);
      d.speedCur = 1.8;
      d.phase = 'returning';
      d.stage = 'returning';
      d.landedAway = false;
      logEvent('reroute', 1, d.id, { cmd: 'b_manual_return', to: back.id });
      return { ok: true, phase: 'returning', note: `${d.id} 已收到返航指令，正慢速飞回 ${back.name}` };
    }
    const atHome = !d.parkPort || !d.home || d.parkPort.id === d.home.id;
    if ((d.phase === 'idle' && atHome) || d.phase === 'charging') {
      return { ok: true, note: '已在机巢' };
    }
    const waitingForRelease = d.phase === 'awaiting_b' || d.phase === 'awaiting_takeoff';
    clearManualState();
    const orphanedId = d.orderId;
    const orphanedTaskId = d.taskId;
    d.orderId = null;
    d.taskId = null;
    if (orphanedId) {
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
    if (orphanedTaskId) {
      query(
        `UPDATE drone d JOIN task t ON t.id=d.current_task_id AND t.drone_id=d.id
         SET d.current_task_id=NULL, t.status='aborted'
         WHERE d.id=? AND t.id=? AND t.status IN ('assigned','takeoff','enroute','returning')`,
        [d.id, orphanedTaskId]
      ).then(({ affectedRows }) => {
        if (affectedRows && d.persistedTaskId === orphanedTaskId) d.persistedTaskId = null;
      }).catch(reportStateWriteFailure);
    }
    if (waitingForRelease && d.alt <= 1 && atHome) {
      d.phase = 'idle';
      d.stage = null;
      d.payloadLoaded = false;
      return { ok: true, phase: 'idle', note: '已撤回待放行任务' };
    }
    if (d.alt <= 1 && state.weatherMeltdown.active) {
      d.phase = 'idle';
      d.stage = null;
      d.payloadLoaded = false;
      return { ok: true, phase: 'idle', note: '气象熔断期间已原地撤单停机' };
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
    if (faultBlocksResume(d)) throw dispatchConflict('机体处于故障处置或检修状态，不能恢复作业');
    if (state.weatherMeltdown.active && d.alt <= 2) {
      throw dispatchConflict('当前处于气象熔断红锁停飞状态，地面机体禁止恢复起飞');
    }
    d.paused = false;
    logEvent('takeoff', 1, d.id, { cmd: 'resume' });
    return { ok: true, phase: d.phase, note: '已恢复飞行' };
  }

  if (cmd === 'estop') {
    const apart = d.alt;
    const orphanedId = d.orderId;
    const orphanedTaskId = d.taskId;
    d.orderId = null;
    d.taskId = null;
    if (orphanedId) {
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
    if (orphanedTaskId) {
      query(
        `UPDATE drone d JOIN task t ON t.id=d.current_task_id AND t.drone_id=d.id
         SET d.current_task_id=NULL, t.status='aborted'
         WHERE d.id=? AND t.id=? AND t.status IN ('assigned','takeoff','enroute','returning')`,
        [d.id, orphanedTaskId]
      ).then(({ affectedRows }) => {
        if (affectedRows && d.persistedTaskId === orphanedTaskId) d.persistedTaskId = null;
      }).catch(reportStateWriteFailure);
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
    d.faultFrozen = false;
    d.maintenanceFrozen = false;
    d.faultIncidentId = null;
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
    if (state.weatherMeltdown.active) {
      throw dispatchConflict('气象熔断停飞期间禁止切换航线起飞，请先解除熔断');
    }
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

// 故障机交给 D 岗返航检修，未完成的订单同时交回 C 岗补派。
function findNearestAnyPort(lat, lon) {
  let best = null;
  let bestDist = Infinity;
  for (const port of state.ports.values()) {
    const dist = haversine(lat, lon, port.lat, port.lon);
    if (dist < bestDist) {
      bestDist = dist;
      best = port;
    }
  }
  return { port: best, distM: Math.round(bestDist) };
}

async function injectFault(droneId) {
  let d = droneId ? state.drones.get(droneId) : null;
  if (droneId && !d) throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
  const available = x => !x._assigning && !x._confirming && !x._recordingArrival &&
    !x.faultIncidentId && !x.faultFrozen && !x.maintenanceFrozen && !x.manual &&
    ['idle', 'enroute', 'takeoff', 'loading', 'awaiting_takeoff', 'awaiting_b'].includes(x.phase);
  if (!d) {
    d =
      [...state.drones.values()].find(
        (x) => x.orderId && available(x)
      ) ||
      [...state.drones.values()].find((x) => x.phase === 'idle' && available(x));
  }
  if (!d) throw new AppError('当前无可用正常机体用于故障补派演练', 409);

  const existing = state.faultIncidents.find((x) => x.droneId === d.id && x.step !== 'resolved');
  if (existing) return { ok: true, faultDrone: d.id, incident: existing, alreadyFaulted: true };

  if (!available(d) || state.weatherMeltdown.active) throw dispatchConflict('该机体当前不可发起故障演练');

  // 若选中机体尚未起飞，模拟刚离开起运点（离地 18m）并绑定/创建一笔在途任务以便完整演示 6 步闭环
  let orderId = d.orderId;
  if (!orderId) {
    const pendingOrd = state.orders.find((o) => o.status === 'pending' && !o._assigning && !o._updatingControl &&
      o.confirmStatus === 'confirmed' && !o._splitting && !o.extra?.replacementFor && (!o.extra?.paymentRequired || o.paymentStatus === 'succeeded'));
    if (pendingOrd) {
      pendingOrd.status = 'in_flight';
      pendingOrd.assignedDrone = d.id;
      pendingOrd.hold = true;
      orderId = pendingOrd.id;
      d.orderId = pendingOrd.id;
      d.fromId = pendingOrd.from_port;
      d.toId = pendingOrd.to_port;
    }
  }
  if (d.alt < 12) {
    d.alt = 18;
    d.lat = Number(d.lat) + 0.00055;
    d.lon = Number(d.lon) + 0.00045;
  }
  d.paused = true;
  if (['idle','awaiting_takeoff','awaiting_b','loading','takeoff'].includes(d.phase)) d.phase = 'enroute';
  const { port: nearestPort, distM } = findNearestAnyPort(d.lat, d.lon);
  const batteryTempC = Number((66.5 + Math.random() * 5.2).toFixed(1));
  const cellDeltaV = Number((0.38 + Math.random() * 0.14).toFixed(2));
  const incident = {
    id: 'FLT-' + randomUUID().replaceAll('-', '').slice(0, 20),
    droneId: d.id,
    model: state.profiles.get(d.id)?.model || d.model,
    orderId: orderId || null,
    step: 'alerted', // alerted -> c_frozen -> b_returning -> b_landed -> b_cooled -> b_logged -> resolved
    batteryTempC,
    cellDeltaV,
    batteryPct: Number(d.battery.toFixed(1)),
    nearestPortId: nearestPort?.id || d.home?.id || 'P04',
    nearestPortName: nearestPort?.name || d.home?.name || '彭城镇场镇',
    nearestDistM: Number.isFinite(distM) ? distM : 120,
    createdAt: Date.now(),
    cooledAt: null,
    loggedAt: null,
    resolvedAt: null,
  };
  d.faultIncidentId = incident.id;
  state.faultIncidents.unshift(incident);
  // 未结单始终可操作，只限制历史记录的数量。
  let history = 0;
  state.faultIncidents = state.faultIncidents.filter(x => x.step !== 'resolved' || ++history <= 10);

  const title = `🔋 ${d.id} 离港电池温压异常报警`;
  const detail = `电芯温度 ${batteryTempC}°C · 压差 ${cellDeltaV}V 超限！已悬停暂停航线，请 C 岗立即标记异常待处置并冻结该机、通知 D 岗就近返航`;
  logEvent('drone_fault', 3, d.id, { title, detail, orderId, batteryTempC, cellDeltaV, incidentId: incident.id });
  pushAlert('critical', 'BATTERY_TEMP_FAULT', title, detail, d.id, orderId, false);
  return { ok: true, faultDrone: d.id, orphanedOrder: orderId || null, incident };
}

async function handleFaultCAction(incidentId) {
  const inc = state.faultIncidents.find((x) => x.id === incidentId);
  if (!inc) throw new AppError('未找到对应故障处置单', 404);
  if (inc.step !== 'alerted') return { ok: true, incident: inc, duplicate: true };
  const d = state.drones.get(inc.droneId);
  if (d) {
    d.paused = true;
    d.faultFrozen = true;
  }
  if (inc.orderId && d) {
    if (inc.freezing) throw dispatchConflict('正在冻结故障机，请勿重复操作');
    inc.freezing = true;
    try {
      const stops = [{ orderId: inc.orderId, taskId: d.taskId }, ...(d.loadedStops || [])];
      const affected = stops.map(stop => state.orders.find(o => o.id === stop.orderId))
        .filter(o => o && o.assignedDrone === d.id && ['assigned','in_flight','awaiting_b'].includes(o.status));
      await Promise.all(affected.map(o => o._insertPromise));
      await transaction(async tx => {
        for (const o of affected) {
          const updated = await tx(
            `UPDATE delivery_order SET status='pending', dispatch_hold=1, confirm_status='confirmed',
               extra=JSON_SET(COALESCE(extra,JSON_OBJECT()), '$.replacementFor', ?, '$.faultId', ?)
             WHERE id=? AND status IN ('pending','assigned','in_flight')`, [d.id, inc.id, o.id]);
          if (!updated.affectedRows) throw dispatchConflict('订单状态已变化，请刷新');
        }
        for (const stop of stops) {
          if (stop.taskId) await tx("UPDATE task SET status='aborted' WHERE id=? AND drone_id=? AND status NOT IN ('done','arrived')", [stop.taskId, d.id]);
        }
        await tx("UPDATE drone SET current_task_id=NULL WHERE id=? AND current_task_id=?", [d.id, d.taskId || null]);
      });
      for (const o of affected) {
        Object.assign(o, { status: 'pending', hold: true, assignedDrone: null, confirmStatus: 'confirmed',
          etaTargetAt: null, reason: '原机已冻结 · 待备选派单',
          extra: { ...o.extra, replacementFor: d.id, faultId: inc.id } });
        state.automaticMatchFailures.delete(o);
      }
      Object.assign(d, { orderId: null, taskId: null, persistedTaskId: null, mergeIds: [], loadedStops: [], extraPickups: [] });
    } finally {
      delete inc.freezing;
    }
  }
  inc.step = 'c_frozen';
  inc.cFrozenAt = Date.now();
  pushAlert(
    'critical',
    'FAULT_NOTIFY_B',
    `C 岗已冻结 ${inc.droneId} · 通知 D 岗就近返航`,
    `订单 ${inc.orderId || '无关联单'} 已进入备选派单队列，请 D 岗核对电池(${inc.batteryTempC}°C / 压差 ${inc.cellDeltaV}V)并执行就近降点「${inc.nearestPortName}」返航`,
    inc.droneId,
    inc.orderId || null
  );
  return { ok: true, incident: inc };
}

async function handleFaultBAction(incidentId, action) {
  const inc = state.faultIncidents.find((x) => x.id === incidentId);
  if (!inc) throw new AppError('未找到对应故障处置单', 404);
  const d = state.drones.get(inc.droneId);
  if (!d) throw new AppError('关联无人机不存在', 404);

  if (inc.step === 'alerted') throw dispatchConflict('请先由 C 岗冻结并通知返航');
  if (inc.step === 'resolved') return { ok: true, incident: inc, duplicate: true };
  const requiredStep = { rtb: 'c_frozen', cool: 'b_landed', export_log: 'b_cooled', confirm_maintenance: 'b_logged' };
  if (!Object.hasOwn(requiredStep, action)) throw new AppError('未知故障处置动作', 400);
  const repeatExport = action === 'export_log' && inc.step === 'b_logged';
  if (!repeatExport && (inc.step !== requiredStep[action] || inc.finishing)) {
    throw dispatchConflict('故障处置进度已变化，请按返航落地、断电冷却、导出日志、确认检修的顺序操作');
  }
  if (action === 'rtb') {
    const targetPort = state.ports.get(inc.nearestPortId) || d.home;
    d.paused = false;
    d.manual = false;
    d.manualHolder = null;
    d.parkPort = targetPort;
    d.toId = targetPort.id;
    d._faultLandingIncidentId = inc.id;
    setupLeg(d, { lon: d.lon, lat: d.lat }, targetPort, 18, { allowStartInside: true, preserveAlt: true });
    d.phase = 'returning';
    d.stage = 'returning';
    inc.step = 'b_returning';
    inc.rtbStartedAt = Date.now();
    pushAlert(
      'warn',
      'FAULT_B_RTB',
      `D 岗已执行 ${inc.droneId} 就近返航`,
      `正缓速返回「${targetPort.name}」，落地后请执行断电冷却与日志导出`,
      inc.droneId,
      inc.orderId || null
    );
    return { ok: true, incident: inc };
  }

  if (action === 'cool') {
    inc.step = 'b_cooled';
    inc.cooledAt = Date.now();
    d.alt = 0;
    d.phase = 'landed';
    d.speedCur = 0;
    logEvent('maint_cool', 2, d.id, { incidentId: inc.id, batteryTempC: inc.batteryTempC });
    return { ok: true, incident: inc, note: '已完成断电冷却隔离' };
  }

  if (action === 'export_log') {
    inc.step = 'b_logged';
    inc.loggedAt ??= Date.now();
    const lines = [
      `=== 彭城坝低空物流数字孪生 · 异常飞行遥测日志 ===`,
      `故障单号: ${inc.id}`,
      `机体编号: ${inc.droneId} (${inc.model})`,
      `关联订单: ${inc.orderId || '无'}`,
      `触发时间: ${new Date(inc.createdAt).toISOString()}`,
      `告警项目: 电池核心温度 ${inc.batteryTempC}°C (>60°C 阈值) / 电芯最大压差 ${inc.cellDeltaV}V (>0.30V 阈值)`,
      `剩余电量: ${inc.batteryPct}%`,
      `就近迫降点: ${inc.nearestPortId} ${inc.nearestPortName}`,
      `C 岗处置: 订单标记异常待处置 · 冻结新单派发`,
      `D 岗处置: 核对动力链路 · 就近返航落地 · 断电冷却完成`,
      `诊断建议: 确认电芯内阻与温控异常，建议置为「检修冻结」并更换电池包`,
    ];
    const logContent = lines.join('\r\n');
    if (!repeatExport) logEvent('maint_log_export', 1, d.id, { incidentId: inc.id });
    return { ok: true, incident: inc, duplicate: repeatExport, filename: `flight-fault-${inc.droneId}-${inc.id}.txt`, logContent };
  }

  if (action === 'confirm_maintenance') {
    inc.finishing = true;
    try {
      await query("UPDATE drone SET status='fault', current_task_id=NULL WHERE id=?", [d.id]);
    } finally {
      delete inc.finishing;
    }
    d.phase = 'fault';
    d.maintenanceFrozen = true;
    d.faultFrozen = true;
    d.paused = false;
    d.orderId = null;
    d.taskId = null;
    inc.step = 'resolved';
    inc.resolvedAt = Date.now();
    // C 岗可能已经派出备选机，检修只结束原机事件，不能再次退单。
    pushAlert(
      'info',
      'FAULT_REQUEUE_C',
      `${inc.droneId} 已置为「检修冻结」· 原机处置完成`,
      `订单 ${inc.orderId || '—'} 的补派进度可在 C 岗订单池查看`,
      inc.droneId,
      inc.orderId || null
    );
    await invalidateReports();
    return { ok: true, incident: inc };
  }

  throw new AppError(`未知故障处置动作: ${action}`, 400);
}

// ---- 气象突变熔断：全场停飞返航 + 吊运转陆运 / 农飞顺延 ----
let weatherBusy = false;
async function weatherChange(run) {
  if (weatherBusy) throw new AppError('气象工单正在更新，请稍后重试', 409);
  weatherBusy = true;
  try { return await run(); } finally { weatherBusy = false; }
}

function setWeatherMeltdown(active, reason) {
  return weatherChange(() => applyWeatherMeltdown(active, reason));
}

async function applyWeatherMeltdown(active, reason = '阵风12米/秒，超过低空作业任务10米/秒的熔断阈值') {
  if (active && state.weatherMeltdown.active) {
    const { landRoutes = [], totalAffected, freightCount = 0 } = state.weatherMeltdown;
    return { ok: true, active: true, timeScale: state.timeScale, recalled: 0,
      liftAffected: freightCount, agriAffected: totalAffected - freightCount, landRoutes };
  }
  state.weatherMeltdown.active = !!active;
  state.weatherMeltdown.reason = active ? reason : '';
  if (!active) {
    Object.assign(state.weatherMeltdown, { stage: null, incidentId: null, freightCount: 0, publishedAt: null });
    state.weatherMeltdown.totalAffected = 0;
    state.weatherMeltdown.landBatches = [];
    state.weatherMeltdown.landRoutes = [];
    state.weatherMeltdown.etaCommitText = '';
    for (const o of state.orders) {
      if (o.status === 'weather_postponed' || o.status === 'land_transfer') {
        const wasLand = o.status === 'land_transfer';
        o.status = 'pending';
        const needsPay = Boolean(o.extra?.paymentRequired && !o.extra?.paid);
        o.hold = o.confirmStatus !== 'confirmed' || needsPay;
        o.reason = null;
        if (wasLand) {
          delete o.landBatch;
          if (o.extra?.landTransfer) {
            o.extra = {
              ...o.extra,
              landTransfer: {
                ...o.extra.landTransfer,
                active: false,
                clearedAt: new Date().toISOString(),
              },
            };
          }
          await query(
            "UPDATE delivery_order SET dispatch_hold=?, extra=? WHERE id=? AND status='pending'",
            [Number(o.hold), JSON.stringify(o.extra || {}), o.id]
          ).catch(reportStateWriteFailure);
        } else {
          await query(
            "UPDATE delivery_order SET dispatch_hold=? WHERE id=? AND status='pending'",
            [Number(o.hold), o.id]
          ).catch(reportStateWriteFailure);
        }
      }
    }
    pushAlert('info', 'WEATHER_CLEAR', '气象预警解除 · 恢复低空通航', '运力池已解除红色锁定，重新开放撮合派单');
    return { ok: true, active: false };
  }

  state.weatherMeltdown.startedAt = Date.now();
  // C岗注入气象突变后，若当前飞行倍速为 1x 或 2x，自动调至 3x 加速飞往附近备降点降落
  if (Number(state.timeScale || 1) < 3) {
    state.timeScale = 3;
  }
  // Finish concurrent dispatches and deliveries before capturing outstanding flight legs.
  const assignments = [...state.drones.values()].flatMap(d => [d._assigning, d._recordingArrival]).filter(Boolean);
  if (assignments.length) {
    await Promise.all(assignments);
    if (!state.weatherMeltdown.active) return { ok: true, active: false };
  }
  let recalled = 0;
  const writes = [];
  const activeOrders = new Map();
  for (const d of state.drones.values()) {
    // 故障处置由独立返航流程接管，不能解锁、清空其订单或覆盖降点。
    if (d.faultFrozen || d.faultIncidentId) continue;
    const normalReturn = d.phase === 'returning';
    if (!normalReturn && !['enroute', 'takeoff', 'loading', 'awaiting_b', 'awaiting_takeoff', 'manual', 'hovering', 'delivering'].includes(d.phase)) continue;
    // Capture unfinished stops before clearing the aircraft. Do not release them back to the pool.
    if (!normalReturn && d.orderId && d.taskId) {
      activeOrders.set(d.orderId, d.id);
      for (const stop of d.loadedStops || []) {
        activeOrders.set(stop.orderId, d.id);
        writes.push(query("UPDATE task SET status='aborted' WHERE id=? AND status='assigned'",
          [stop.taskId]).catch(reportStateWriteFailure));
      }
    }
    d.loadedStops = [];
    d.extraPickups = [];
    d.mergeIds = [];
    const { taskId } = d;
    d.orderId = null;
    d.taskId = null;
    d.paused = false;
    d.manual = false;
    d.manualHolder = null;
    clearManualNfzState(d);
    resetManualVelocity(d);
    if (d.alt > 2) {
      // 气象熔断：在飞无人机立即返回就近安全降落点（覆盖 P01–P10 含王家山备降点）
      const nearest = findNearestAnyPort(d.lat, d.lon).port || d.home;
      d.parkPort = nearest;
      d.toId = nearest.id;
      setupLeg(d, { lon: d.lon, lat: d.lat }, nearest, 22, { allowStartInside: true, preserveAlt: true });
      d.phase = 'returning';
      d.stage = 'returning';
    } else {
      d.phase = 'idle';
      d.stage = null;
      d.timer = 0;
      d.payloadLoaded = false;
    }
    if (taskId) {
      writes.push(query(
        `UPDATE drone d JOIN task t ON t.id=d.current_task_id AND t.drone_id=d.id
         SET d.current_task_id=NULL, t.status=IF(t.status='arrived','done','aborted')
         WHERE d.id=? AND t.id=? AND t.status IN ('assigned','takeoff','enroute','returning','arrived')`,
        [d.id, taskId]
      ).then(({ affectedRows }) => {
        if (affectedRows && d.persistedTaskId === taskId) d.persistedTaskId = null;
      }).catch(reportStateWriteFailure));
    }
    recalled++;
  }

  const liftAffected = [];
  const agriAffected = [];
  for (const o of state.orders) {
    if (activeOrders.get(o.id) !== o.assignedDrone || !activeOrders.has(o.id) ||
        !['assigned', 'in_flight', 'awaiting_b'].includes(o.status)) continue;
    const freight = ['lift', 'downlink'].includes(o.extra?.serviceType || 'lift');
    (freight ? liftAffected : agriAffected).push(o.id);
    Object.assign(o, {
      assignedDrone: null, hold: true, status: 'weather_postponed',
      reason: freight ? '气象停飞 · 待安排接驳' : '气象顺延 · 待复飞改期',
    });
    writes.push(query("UPDATE delivery_order SET status='pending', dispatch_hold=1 WHERE id=? AND status IN ('pending','assigned','in_flight')",
      [o.id]).catch(reportStateWriteFailure));
  }
  await Promise.all(writes);
  const incidentId = require('node:crypto').randomUUID();
  Object.assign(state.weatherMeltdown, {
    incidentId, stage: 'alert', freightCount: liftAffected.length,
    totalAffected: liftAffected.length + agriAffected.length, etaCommitText: '', landRoutes: [], landBatches: [],
  });
  pushAlert('critical', 'WEATHER_MELTDOWN', '气象熔断 · 暂停低空作业',
    `召回 ${recalled} 架，${liftAffected.length} 单配送待安排接驳，${agriAffected.length} 单农飞顺延`, null, null);
  return { ok: true, active: true, incidentId, timeScale: state.timeScale, recalled,
    liftAffected: liftAffected.length, agriAffected: agriAffected.length, landRoutes: [] };
}

function advanceWeatherOrder(action, incidentId) {
  return weatherChange(async () => {
    const w = state.weatherMeltdown;
    const next = { issue: 'issued', plan: 'planned', publish: 'published' };
    const required = { issue: 'alert', plan: 'issued', publish: 'planned' };
    if (!w.active || !incidentId || w.incidentId !== incidentId) throw new AppError('气象工单已失效，请刷新', 409);
    if (w.stage === next[action]) return { ok: true, stage: w.stage };
    if (!required[action] || w.stage !== required[action]) throw new AppError('请按下发、规划、同步的顺序处理工单', 409);
    if (action === 'issue') {
      pushAlert('warn', 'WEATHER_ISSUED', 'C 岗已下发降级工单', `${w.freightCount} 单配送待 D 岗规划`);
    } else if (action === 'plan') {
      const freight = state.orders.filter(o => o.status === 'weather_postponed' &&
        ['lift', 'downlink'].includes(o.extra?.serviceType || 'lift'));
      if (!freight.length || freight.length !== w.freightCount) throw new AppError('无可转运订单或任务已变化', 409);
      const batches = new Map();
      const routes = freight.map(o => {
        const from = state.ports.get(o.from_port), to = state.ports.get(o.to_port);
        if (!from || !to || from.id === to.id) throw new AppError('转运站点无效，无法规划路线', 409);
        const key = JSON.stringify([o.extra?.wave || '', from.id]);
        if (!batches.has(key)) {
          const batchNo = `${o.extra?.wave || '村镇接驳'} · 班次 ${String(batches.size + 1).padStart(2, '0')}`;
          batches.set(key, { batchNo, orders: [], total: 0, done: 0, remainSec: 0 });
        }
        const batch = batches.get(key);
        batch.orders.push(o.id);
        batch.total++;
        batch.remainSec += 6;
        const km = haversine(from.lat, from.lon, to.lat, to.lon) / 1000;
        return { orderId: o.id, batchNo: batch.batchNo, fromPort: from.id, toPort: to.id,
          fromName: from.name, toName: to.name, etaMinutes: Math.max(15, Math.min(45, Math.round(14 + km * 9))) };
      });
      w.landRoutes = routes;
      w.landBatches = [...batches.values()];
    } else {
      const pushedAt = new Date().toISOString();
      const updates = w.landRoutes.map(route => {
        const order = state.orders.find(o => o.id === route.orderId && o.status === 'weather_postponed');
        if (!order) throw new AppError('订单状态已变化，不能同步', 409);
        const etaCommitText = `预计 ${route.etaMinutes} 分钟内由地面接驳车沿村道送达`;
        const landTransfer = { active: true, batchNo: route.batchNo, etaMinutes: route.etaMinutes,
          etaCommitText, pushedAt, reason: '气象熔断 · 地面接驳' };
        return { order, extra: { ...order.extra, landTransfer } };
      });
      await transaction(async tx => {
        for (const { order, extra } of updates) {
          const result = await tx("UPDATE delivery_order SET extra=? WHERE id=? AND status='pending' AND dispatch_hold=1",
            [JSON.stringify(extra), order.id]);
          if (!result.affectedRows) throw new AppError('订单状态已变化，未推送时效承诺', 409);
        }
      });
      for (const { order, extra } of updates) {
        Object.assign(order, { status: 'land_transfer', extra, landBatch: extra.landTransfer.batchNo, reason: null });
      }
      w.publishedAt = Date.now();
      w.etaCommitText = '已同步陆运时效承诺，具体时间请查看订单详情';
      pushAlert('info', 'WEATHER_PUBLISHED', 'D 岗已同步时效承诺', `${updates.length} 单已转陆运`);
    }
    w.stage = next[action];
    return { ok: true, stage: w.stage };
  });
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
  if (patch.manualTakeoffGate !== undefined) {
    cur.manualTakeoffGate = Boolean(patch.manualTakeoffGate);
    if (!cur.manualTakeoffGate) {
      // 关闭人工装卸门控后，立即自动放行正在等待起飞或返航的机体
      for (const d of state.drones.values()) {
        if (d.phase === 'awaiting_takeoff' && !state.weatherMeltdown.active) {
          beginTakeoff(d);
        } else if (d.phase === 'awaiting_return') {
          if (shouldAutoReturnForBattery(d) && d.home && (!d.parkPort || d.parkPort.id !== d.home.id)) {
            d.parkPort = d.home;
            d.toId = d.home.id;
            setupLeg(d, { lon: d.lon, lat: d.lat }, d.home, 22);
            d.phase = 'returning';
            d.stage = 'returning';
          } else {
            d.phase = 'idle';
            d.stage = null;
          }
        }
      }
    }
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
    let faultSkipped = 0;
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || !d.paused) continue;
      if (faultBlocksResume(d)) {
        faultSkipped++;
        continue;
      }
      await droneCommand(d.id, 'resume', { source: 'B' });
      affected.push(d.id);
    }
    const note = affected.length ? `已恢复飞行（${affected.length} 架机体继续执行原航段）` : '当前无可恢复飞行的悬停机体';
    return {
      ok: true,
      action,
      count: affected.length,
      affected,
      note: faultSkipped ? `${note} · ${faultSkipped} 架故障或检修机体保持暂停` : note,
    };
  }
  if (action === 'return_all') {
    for (const d of state.drones.values()) {
      if (d.manual || d.phase === 'manual' || d.phase === 'fault' || d.faultIncidentId) continue;
      const airborne = ['enroute', 'takeoff', 'hovering', 'loading', 'awaiting_b', 'awaiting_takeoff'].includes(d.phase) && d.phase !== 'returning';
      const parkedAway = (d.phase === 'idle' || d.phase === 'awaiting_return') && d.parkPort && d.home && d.parkPort.id !== d.home.id;
      if (airborne) {
        await droneCommand(d.id, 'return', { source: 'B' });
        affected.push(d.id);
      } else if (parkedAway && !state.weatherMeltdown.active) {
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
      if (d.faultIncidentId && !d.maintenanceFrozen) continue;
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
  pushConflictToB,
  injectAbort,
  injectConflict,
  droneCommand,
  injectFault,
  handleFaultCAction,
  handleFaultBAction,
  setWeatherMeltdown,
  advanceWeatherOrder,
  setFleetPolicy,
  fleetBatchCommand,
  drainPendingRecoveries,
};
