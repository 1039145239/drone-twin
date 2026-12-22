const orderNumbers = require('../order_numbers');
const { query, transaction, orderTransaction } = require('../db');
const { patrolTask } = require('../../shared/operations.mjs');
const { checkProfileCompleteness } = require('../analytics');
const { logger } = require('../lib/logger');
const { AppError } = require('../lib/errors');
const { getOrderGroup, parseOrderExtra, summarizeFulfillment } = require('../order_fulfillment');
const { parseRoster, airspacePorts, serviceTypes } = require('../dispatch_policy');
const { orderQuote, allocateSortieRevenue } = require('../order_pricing');
const { loadModelCostMap, loadYearSortiesByDrone, resolveModelCostParam, calcDroneDynamicCost } = require('../model_costs');
const { deviceModels, defaultUnitCostForModel, profileFieldError, profileNumber, profileNumbers, profileText } = require('../../src/droneProfileFields.mjs');
const {
  state,
  DISTANCE_SCALE,
  FULL_BATTERY_RANGE_KM,
  CRUISE_MPS,
  plannedBatteryUse,
  DISPATCH_CONFIG_KEY,
  AUTO_GEN_ORDERS,
  REFRESH_MS,
  getFleetCruiseMps,
  pushAlert,
  dispatchConflict,
  pendingDispatchStage,
} = require('./state');
const { haversine, polygonMetrics, serializeZoneRow } = require('./pathfinding');
const { readDispatchCostModel, preflightChecks, getMaxApprovedPayloadKg, tryDispatch, maybeNewOrder } = require('./dispatch_engine');
const { step, checkOperationalTimers, detectConflicts, drainPendingRecoveries } = require('./physics_loop');
const { computeMergeSuggestions, mergeGroups } = require('./merge_engine');

const log = logger.child({ module: 'simulation' });
let dispatchControlWrite = Promise.resolve();

async function saveDispatchControl(changes) {
  const activateAutomaticFlight = (changes.autoConfirmOrders === true || changes.defaultDispatchMode === 'auto')
    && (changes.autoConfirmOrders ?? state.autoConfirmOrders)
    && (changes.defaultDispatchMode ?? state.defaultDispatchMode) === 'auto';
  const orders = activateAutomaticFlight ? state.orders.filter((order) =>
    order.extra?.source === 'miniapp' && order.status === 'pending' && order.confirmStatus === 'confirmed'
    && (order.hold || order.dispatchMode !== 'auto') && !order.aborted
    && !order._assigning && !order._updatingControl && !order._splitting) : [];

  for (const order of orders) order._updatingControl = true;
  try {
    const updated = await orderTransaction(async (tx) => {
      await tx(
        'INSERT INTO config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=JSON_MERGE_PATCH(value, VALUES(value))',
        [DISPATCH_CONFIG_KEY, JSON.stringify(changes)]
      );
      if (!orders.length) return [];
      await Promise.all(orders.map((order) => order._insertPromise));
      const rows = await tx(`SELECT o.id, o.dispatch_hold,
        EXISTS (SELECT 1 FROM task t WHERE t.order_id=o.id) AS has_task,
        (COALESCE(o.extra->>'$.paymentRequired', 'false') <> 'true' OR EXISTS (
          SELECT 1 FROM miniapp_payment p WHERE p.order_id=SUBSTRING_INDEX(o.id, '-', 1) AND p.status='succeeded'
        )) AS may_release
        FROM delivery_order o FORCE INDEX (PRIMARY)
        WHERE o.id IN (${orders.map(() => '?').join(',')}) AND o.status='pending' AND o.confirm_status='confirmed'
          AND o.extra->>'$.source'='miniapp'
        ORDER BY o.id FOR UPDATE`, orders.map((order) => order.id));

      // Held orders that already flew stay pending explicit recovery.
      const eligible = rows.filter((row) => !row.dispatch_hold || !row.has_task);
      for (const row of eligible) {
        await tx("UPDATE delivery_order SET dispatch_mode='auto', dispatch_hold=IF(?,0,dispatch_hold) WHERE id=?",
          [row.may_release, row.id]);
      }
      return eligible;
    });
    Object.assign(state, changes);
    const byId = new Map(orders.map((order) => [order.id, order]));
    for (const row of updated) {
      const order = byId.get(row.id);
      order.dispatchMode = 'auto';
      if (row.may_release) order.hold = false;
      state.automaticMatchFailures.delete(order);
    }
  } finally {
    for (const order of orders) delete order._updatingControl;
  }
}

async function setConfirmMode(autoConfirm, defaultDispatchMode) {
  const changes = {};
  if (autoConfirm !== undefined) {
    if (typeof autoConfirm !== 'boolean') throw new AppError('订单确认模式应为布尔值');
    changes.autoConfirmOrders = autoConfirm;
  }
  if (defaultDispatchMode !== undefined) {
    if (!['auto', 'confirm_b'].includes(defaultDispatchMode)) throw new AppError('未知派单模式');
    changes.defaultDispatchMode = defaultDispatchMode;
  }
  if (Object.keys(changes).length) {
    const write = dispatchControlWrite.then(() => saveDispatchControl(changes));
    dispatchControlWrite = write.catch(() => {});
    await write;
  }
  return {
    ok: true,
    autoConfirmOrders: state.autoConfirmOrders,
    defaultDispatchMode: state.defaultDispatchMode,
  };
}

async function setMergeRules({ proximityM, minBatteryPct, maxOrders }) {
  const changes = { mergeProximityM: proximityM };
  if (minBatteryPct !== undefined) changes.mergeMinBatteryPct = minBatteryPct;
  if (maxOrders !== undefined) changes.mergeMaxOrders = maxOrders;
  const write = dispatchControlWrite.then(() => saveDispatchControl(changes));
  dispatchControlWrite = write.catch(() => {});
  await write;
  return { ok: true, ...computeMergeSuggestions() };
}

async function importPoolDrones(ids, next = false) {
  const write = dispatchControlWrite.then(async () => {
    // 在同一写入队列中选机和入池，避免两端同时执行时重复选中一架。
    if (next) {
      const available = [...state.profiles.values()]
        .filter(p => p.reviewStatus === 'approved' && state.drones.has(p.droneId) && !state.importedDroneIds.includes(p.droneId))
        .map(p => p.droneId)
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
      if (!available.length) return { ok: true, importedDroneIds: state.importedDroneIds, addedId: null };
      ids = [available[0]];
    }
    if (ids.some(id => state.profiles.get(id)?.reviewStatus !== 'approved')) {
      throw new AppError('所选设备未通过审核，请刷新档案后重试');
    }
    const importedDroneIds = ids.length ? [...new Set([...state.importedDroneIds, ...ids])] : [];
    await saveDispatchControl({ importedDroneIds });
    return { ok: true, importedDroneIds, ...(next ? { addedId: ids[0] } : {}) };
  });
  dispatchControlWrite = write.catch(() => {});
  return write;
}

async function loadDispatchControl() {
  const [row] = await query('SELECT value FROM config WHERE `key`=?', [DISPATCH_CONFIG_KEY]);
  const config = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
  state.importedDroneIds = Array.isArray(config?.importedDroneIds) ? config.importedDroneIds : [];
  state.mergeProximityM = config?.mergeProximityM ?? 500;
  state.mergeMinBatteryPct = config?.mergeMinBatteryPct ?? 20;
  state.mergeMaxOrders = config?.mergeMaxOrders ?? 8;
  if (typeof config?.autoConfirmOrders === 'boolean') state.autoConfirmOrders = config.autoConfirmOrders;
  if (['auto', 'confirm_b'].includes(config?.defaultDispatchMode)) state.defaultDispatchMode = config.defaultDispatchMode;
}

// ---------------- 载入 ----------------
let zonesInitDone = false;

const DEFAULT_NOFLY_ZONES = [
  { id: 'NFZ-01', name: '彭城坝高压线禁飞区', shape: 'circle', lon: 106.0126, lat: 31.4748, radiusM: 170, altMinM: 0, altMaxM: 300, active: false },
  { id: 'NFZ-02', name: '学校集市临时禁飞区', shape: 'circle', lon: 106.0085, lat: 31.4712, radiusM: 140, altMinM: 0, altMaxM: 300, active: false },
];

function parseJsonSafe(val, fallback = null) {
  if (val == null) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function hydrateZoneRow(row) {
  const extra = parseJsonSafe(row.extra, {}) || {};
  if (extra.visible === false) return null;
  const geom = parseJsonSafe(row.geometry, null);
  const altMinM = Number(row.alt_min_m ?? 0);
  const altMaxM = Number(row.alt_max_m ?? 300);
  const isPoly = extra.shape === 'polygon' || (Array.isArray(geom) && geom.length >= 3);
  if (isPoly && Array.isArray(geom)) {
    const polygon = geom
      .map((p) => (Array.isArray(p) ? { lat: Number(p[0]), lon: Number(p[1]) } : { lon: Number(p?.lon), lat: Number(p?.lat) }))
      .filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat));
    if (polygon.length < 3) return null;
    const m = polygonMetrics(polygon);
    return {
      id: row.id,
      name: row.name,
      shape: 'polygon',
      polygon,
      lon: Number.isFinite(Number(extra.lon)) ? Number(extra.lon) : m.lon,
      lat: Number.isFinite(Number(extra.lat)) ? Number(extra.lat) : m.lat,
      radiusM: Number.isFinite(Number(extra.radiusM)) ? Number(extra.radiusM) : m.radiusM,
      areaSqM: Number.isFinite(Number(extra.areaSqM)) ? Number(extra.areaSqM) : m.areaSqM,
      altMinM,
      altMaxM,
      active: Boolean(extra.active),
      ...(extra.custom ? { custom: true } : {}),
    };
  }
  const lon = Number(extra.lon ?? geom?.lon);
  const lat = Number(extra.lat ?? geom?.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const radiusM = Number(extra.radiusM ?? geom?.radiusM ?? 150);
  return {
    id: row.id,
    name: row.name,
    shape: 'circle',
    lon,
    lat,
    radiusM: Number.isFinite(radiusM) ? radiusM : 150,
    altMinM,
    altMaxM,
    active: Boolean(extra.active),
    ...(extra.custom ? { custom: true } : {}),
  };
}

async function loadZones({ force = false } = {}) {
  if (zonesInitDone && !force) return state.noflyZones;
  let rows = await query("SELECT id, name, kind, geometry, alt_min_m, alt_max_m, extra FROM zone WHERE kind='no_fly' ORDER BY id");
  let hydrated = rows.map(hydrateZoneRow).filter(Boolean);
  if (!hydrated.length) {
    for (const def of DEFAULT_NOFLY_ZONES) {
      await query(
        "INSERT IGNORE INTO zone (id, name, kind, geometry, alt_min_m, alt_max_m, extra) VALUES (?, ?, 'no_fly', ?, ?, ?, ?)",
        serializeZoneRow(def)
      );
    }
    rows = await query("SELECT id, name, kind, geometry, alt_min_m, alt_max_m, extra FROM zone WHERE kind='no_fly' ORDER BY id");
    hydrated = rows.map(hydrateZoneRow).filter(Boolean);
  }
  state.noflyZones = hydrated;
  state.nfzVersion = (state.nfzVersion || 0) + 1;
  zonesInitDone = true;
  return state.noflyZones;
}

async function refreshDispatchCostModel() {
  const [costModel, modelCosts, droneYearSorties] = await Promise.all([
    readDispatchCostModel(),
    loadModelCostMap(query),
    loadYearSortiesByDrone(query),
  ]);
  state.dispatchCostModel = costModel;
  state.modelCosts = modelCosts;
  state.droneYearSorties = droneYearSorties;
}

async function loadStatic({ recoverOrphans = false } = {}) {
  await loadZones();

  await refreshDispatchCostModel();
  const ports = await query('SELECT id,name,lon,lat,alt_m,role FROM vertiport');
  state.ports.clear();
  for (const p of ports) {
    state.ports.set(p.id, { id: p.id, name: p.name, lon: Number(p.lon), lat: Number(p.lat), role: p.role });
  }

  const profilesAtRead = new Map(state.profiles);
  const rows = await query('SELECT id,model,status,battery_pct,home_vertiport,total_flights,current_task_id,extra FROM drone');
  const profRows = await query('SELECT * FROM drone_profile');
  const profById = new Map(profRows.map((x) => [x.drone_id, x]));
  const seen = new Set();
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    seen.add(r.id);
    const home = state.ports.get(profById.get(r.id)?.home_port) || state.ports.get(r.home_vertiport) || state.ports.values().next().value;

    // 读取或补齐 A 岗设备全生命周期档案
    let pr = profById.get(r.id);
    if (!pr) {
      const isHeavy = idx < 8;
      const def = {
        drone_id: r.id,
        model: isHeavy ? 'DJI T100S' : 'DJI FlyCart 30',
        max_payload_kg: isHeavy ? 50.0 : 30.0,
        age_years: Number((0.6 + (idx % 4) * 0.4).toFixed(1)),
        weekly_slots: '周一至周日 07:00-19:00',
        ops_days: 64 + idx * 11,
        battery_cycles: 42 + idx * 9,
        insurance_expiry: '2027-06-30',
        last_maint: '2026-11-20',
        health_score: Number((96 - (idx % 5) * 2.1).toFixed(1)),
        loss_score: Number((4.5 + (idx % 5) * 1.8).toFixed(1)),
        ops_score: Number((95 - (idx % 4) * 1.9).toFixed(1)),
        review_status: 'approved',
        reject_reason: '',
        airspace_zone: '全区适飞走廊',
        radius_km: isHeavy ? 12.0 : 10.5,
        unit_cost: defaultUnitCostForModel(r.model, isHeavy ? 50 : 30),
        service_types: isHeavy ? 'lift,spray,spread,patrol,downlink' : 'lift,patrol,downlink',
        pilot_name: `彭城坝飞手${String(idx + 1).padStart(2, '0')}`,
        pilot_phone: `138****${String(8101 + idx).padStart(4, '0')}`,
        home_port: r.home_vertiport || home?.id || 'P04',
        preferred_routes: `${r.home_vertiport || 'P04'} ↔ 全区骨干航线`,
        source: 'seed',
        uom_registered: r.id === 'D12' ? 0 : 1,
        uom_reg_no: r.id === 'D12' ? '' : `UOM-SC-511381-${r.id}`,
        pilot_certified: r.id === 'D12' ? 0 : 1,
        pilot_cert_no: r.id === 'D12' ? '' : `CAAC-VLOS-5113-${r.id}`,
      };
      try {
        await query(
          `INSERT IGNORE INTO drone_profile
           (drone_id,model,max_payload_kg,age_years,weekly_slots,ops_days,battery_cycles,insurance_expiry,last_maint,health_score,loss_score,ops_score,review_status,reject_reason,airspace_zone,radius_km,unit_cost,service_types,pilot_name,pilot_phone,home_port,preferred_routes,source,uom_registered,uom_reg_no,pilot_certified,pilot_cert_no)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          Object.values(def)
        );
      } catch (err) {
        log.warn({ err, droneId: r.id }, 'default drone profile insert failed');
      }
      pr = def;
    } else if (!pr.pilot_name && pr.source !== 'a_manual' && pr.source !== 'miniapp_pilot') {
      const pilotName = `彭城坝飞手${String(idx + 1).padStart(2, '0')}`;
      const pilotPhone = `138****${String(8101 + idx).padStart(4, '0')}`;
      const homePort = pr.home_port || r.home_vertiport || home?.id || 'P04';
      const prefRoutes = pr.preferred_routes || `${homePort} ↔ 全区骨干航线`;
      pr.pilot_name = pilotName;
      pr.pilot_phone = pilotPhone;
      pr.home_port = homePort;
      pr.preferred_routes = prefRoutes;
      query('UPDATE drone_profile SET pilot_name=?, pilot_phone=?, home_port=?, preferred_routes=? WHERE drone_id=?', [
        pilotName, pilotPhone, homePort, prefRoutes, r.id,
      ]).catch((err) => log.warn({ err, droneId: r.id }, 'default pilot update failed'));
    }

    const current = state.profiles.get(r.id);
    const previous = profilesAtRead.get(r.id);
    if (current && current !== previous && state.drones.has(r.id)) continue;
    state.profiles.set(r.id, {
      droneId: r.id,
      model: pr.model,
      maxPayloadKg: Number(pr.max_payload_kg),
      ageYears: Number(pr.age_years),
      weeklySlots: pr.weekly_slots,
      opsDays: Number(pr.ops_days),
      batteryCycles: Number(pr.battery_cycles),
      insuranceExpiry: pr.insurance_expiry,
      lastMaint: pr.last_maint,
      healthScore: Number(pr.health_score),
      lossScore: Number(pr.loss_score),
      opsScore: Number(pr.ops_score),
      reviewStatus: ['approved', 'rejected'].includes(pr.review_status) ? pr.review_status : 'pending',
      rejectReason: pr.reject_reason || '',
      airspaceZone: pr.airspace_zone ?? '',
      radiusKm: Number(pr.radius_km || 12.0),
      unitCost: Number.isFinite(Number(pr.unit_cost)) ? Number(pr.unit_cost) : defaultUnitCostForModel(pr.model, pr.max_payload_kg),
      serviceTypes: pr.service_types ?? '',
      pilotName: pr.pilot_name || '',
      pilotPhone: pr.pilot_phone || '',
      homePort: pr.home_port || r.home_vertiport || home?.id || 'P04',
      preferredRoutes: pr.preferred_routes ?? '全区骨干航线',
      source: pr.source || 'seed',
      uomRegistered: pr.uom_registered != null ? Boolean(pr.uom_registered) : true,
      uomRegNo: pr.uom_reg_no || '',
      pilotCertified: pr.pilot_certified != null ? Boolean(pr.pilot_certified) : true,
      pilotCertNo: pr.pilot_cert_no || '',
      totalFlights: Number(r.total_flights || 0),
    });

    const existing = state.drones.get(r.id);
    if (existing) {
      existing.home = home;
      existing.model = pr.model;
      continue;
    }
    const mileage = parseOrderExtra(r.extra);
    state.drones.set(r.id, {
      id: r.id,
      model: pr.model,
      home,
      phase: ['charging', 'fault'].includes(r.status) ? r.status : 'idle',
      battery: Number(r.battery_pct),
      lon: home.lon,
      lat: home.lat,
      alt: 0,
      heading: 0,
      prog: 0,
      timer: 0,
      from: null,
      to: null,
      legM: 0,
      cumDistM: Math.max(0, Number(mileage.cumDistM) || 0),
      persistedMileage: Math.max(0, Number(mileage.cumDistM) || 0),
      mileageSince: mileage.mileageSince ?? null,
      payloadLoaded: false,
      hatchLocked: true,
      offRoute: false,
      manualHolder: null,
      taskId: null,
      persistedTaskId: r.current_task_id,
      orderId: null,
      dirty: true,
    });
  }
  for (const id of [...state.drones.keys()]) {
    if (!seen.has(id) && profilesAtRead.has(id)) {
      state.drones.delete(id);
      state.profiles.delete(id);
    }
  }
  await refreshOpenOrders(recoverOrphans);
  state.loadedAt = Date.now();
}

// 恢复订单和中止上次运行的未完成任务必须一起提交，否则旧架次仍可被复核。
async function recoverInterruptedOrder(o, confirmStatus, hold, dispatchMode) {
  const interrupted = await orderTransaction(async tx => {
    const result = await tx(
      "UPDATE delivery_order SET status='pending', confirm_status=?, dispatch_hold=?, dispatch_mode=? WHERE id=? AND status=?",
      [confirmStatus, Number(hold), dispatchMode, o.id, o.status]
    );
    if (!result.affectedRows) return null;
    const tasks = await tx(
      "SELECT id, drone_id FROM task WHERE order_id=? AND status IN ('assigned','takeoff','enroute','returning') FOR UPDATE", [o.id]
    );
    for (const task of tasks) {
      await tx("UPDATE task SET status='aborted' WHERE id=?", [task.id]);
      await tx("UPDATE drone SET current_task_id=NULL WHERE id=? AND current_task_id=?", [task.drone_id, task.id]);
    }
    return tasks;
  });
  if (!interrupted) return false;
  for (const task of interrupted) {
    const drone = state.drones.get(task.drone_id);
    if (drone?.persistedTaskId === task.id) drone.persistedTaskId = null;
  }
  return true;
}

async function refreshOpenOrders(recoverOrphans = false) {
  // 只有服务启动时才能将上次运行遗留的任务复位。定时刷新仅补入新待派单，
  // 不能因当前内存里暂时没有订单，就把数据库里的在途任务退回订单池。
  try {
    const open = await query(
      `SELECT o.id, o.from_port, o.to_port, o.weight_kg, o.status, o.priority, o.extra, o.created_at, o.deadline,
              o.confirm_status, o.dispatch_hold, o.dispatch_mode, p.status AS payment_status
       FROM delivery_order o LEFT JOIN miniapp_payment p ON p.order_id=SUBSTRING_INDEX(o.id,'-',1)
       WHERE o.status='pending' OR (? AND o.status IN ('assigned','in_flight'))
       ORDER BY o.created_at DESC`, [recoverOrphans]
    );
    for (const o of open) {
      if (state.orders.some((order) => order.id === o.id)) continue;
      const confirmStatus = o.confirm_status ?? (o.status === 'pending' ? 'unconfirmed' : 'confirmed');
      const hold = confirmStatus === 'unconfirmed' || Boolean(o.dispatch_hold);
      const dispatchMode = o.dispatch_mode ?? 'confirm_b';
      if (o.status !== 'pending') {
        if (!await recoverInterruptedOrder(o, confirmStatus, hold, dispatchMode)) continue;
      }
      let extra = parseOrderExtra(o.extra);
      // 仅升级尚未确认且从未派飞的旧版 NY022，保留真实农户订单和历史账单。
      if (recoverOrphans && o.status === 'pending' && confirmStatus === 'unconfirmed' &&
          extra.source === 'ops_demo' && extra.priorityBatch && extra.originIds?.length === 1 &&
          extra.originIds[0] === 'NY022' && extra.cargoName === '农产品吊运' && extra.serviceType === 'lift' &&
          Number(o.weight_kg) === 15 && o.from_port === 'P04' && o.to_port === 'P05') {
        const patch = { ...patrolTask, plotName: (state.ports.get(o.to_port)?.name || o.to_port) + ' · ' + patrolTask.cargoName };
        const updated = await query(
          `UPDATE delivery_order SET extra=JSON_MERGE_PATCH(extra, ?)
           WHERE id=? AND status='pending' AND confirm_status='unconfirmed'
           AND NOT EXISTS (SELECT 1 FROM task WHERE order_id=?)`, [JSON.stringify(patch), o.id, o.id]);
        if (updated.affectedRows) extra = { ...extra, ...patch };
      }
      if (extra.splitGroupId && extra.sortieAmount == null) {
        const siblings = await getOrderGroup(query, o.id);
        const group = summarizeFulfillment(siblings);
        if (siblings.length === group.sortieCount && group.sortieCount > 1) {
          siblings.sort((a, b) => Number(a.extra.splitIdx ?? 1) - Number(b.extra.splitIdx ?? 1) || a.id.localeCompare(b.id));
          const groupQuote = orderQuote(siblings[0], state.ports);
          const shares = allocateSortieRevenue(groupQuote, siblings.map((sibling) => Number(sibling.weight_kg)));
          const index = siblings.findIndex((sibling) => sibling.id === o.id);
          if (shares && index !== -1) extra = { ...extra, groupQuote, sortieAmount: shares[index], groupMinSortieAmount: Math.min(...shares) };
        }
      }
      state.orders.push({
        id: o.id,
        displayId: orderNumbers.displayId(o.id),
        from_port: o.from_port,
        to_port: o.to_port,
        weight_kg: Number(o.weight_kg),
        status: 'pending',
        priority: o.priority,
        created_at: o.created_at,
        deadline: o.deadline,
        paymentStatus: o.payment_status ?? 'unpaid',
        extra,
        confirmStatus,
        dispatchMode,
        hold,
      });
    }
  } catch (e) {
    log.warn({ err: e }, 'pending order refresh failed');
  }
}

// ---------------- 遥测录制（用于回放） ----------------
let lastRecord = 0;
let recording = false;
async function recordTelemetry() {
  const now = Date.now();
  if (recording || now - lastRecord < 1000) return;
  lastRecord = now;

  const rows = [];
  const vals = [];
  for (const d of state.drones.values()) {
    rows.push('(?,?,?,?,?,?,?)');
    vals.push(
      d.id,
      new Date(now),
      Number(d.lon.toFixed(7)),
      Number(d.lat.toFixed(7)),
      Math.round(d.alt),
      Number((d.speedCur || 0).toFixed(1)),
      Number(d.battery.toFixed(1))
    );
  }
  if (!rows.length) return;
  recording = true;
  try {
    await query(
      `INSERT IGNORE INTO telemetry_1s (drone_id,ts,lon,lat,alt_m,speed_mps,battery)
       VALUES ${rows.join(',')}`,
      vals
    );
    state.lastTelemetryAt = now;
  } catch (e) {
    log.warn({ err: e }, 'telemetry recording failed');
  } finally {
    recording = false;
  }
}

// ---------------- 落库（低频） ----------------
let lastPersist = 0;
let persisting = false;
async function persist() {
  const now = Date.now();
  if (persisting || !state.drones.size || now - lastPersist < 1000) return;
  lastPersist = now;
  persisting = true;
  const jobs = [];
  for (const d of state.drones.values()) {
    if (d._faulting || d._assigning) continue;
    const status =
      d.phase === 'idle' ? 'idle' :
      d.phase === 'loading' ? 'loading' :
      d.phase === 'takeoff' ? 'takeoff' :
      d.phase === 'enroute' || d.phase === 'returning' ? 'enroute' :
      d.phase === 'delivering' || d.phase === 'hovering' ? 'hovering' :
      d.phase === 'landing' ? 'landing' :
      d.phase === 'charging' ? 'charging' :
      d.phase === 'fault' ? 'fault' :
      d.phase === 'manual' ? 'hovering' : 'idle';

    const distance = Number(d.cumDistM.toFixed(2));
    const battery = Number(d.battery.toFixed(1));
    if (d.mileageSince && distance > (d.persistedMileage ?? 0)) {
      jobs.push(query(
        "UPDATE drone SET status=?, battery_pct=?, extra=JSON_SET(COALESCE(extra,JSON_OBJECT()), '$.cumDistM', ?, '$.mileageSince', ?) WHERE id=?",
        [status, battery, distance, d.mileageSince, d.id]
      ).then(() => { d.persistedMileage = distance; }));
    } else {
      jobs.push(query('UPDATE drone SET status=?, battery_pct=? WHERE id=?', [status, battery, d.id]));
    }
  }
  const writes = await Promise.allSettled(jobs);
  const failure = writes.find((write) => write.status === 'rejected');
  if (failure) log.warn({ err: failure.reason }, 'drone state persistence failed');
  else state.lastPersistAt = now;
  persisting = false;
}

// ---------------- 快照 ----------------
function snapshot() {
  const drones = [];
  for (const d of state.drones.values()) {
    const status =
      d.phase === 'idle' ? 'idle' :
      d.phase === 'awaiting_b' ? 'awaiting_b' :
      d.phase === 'awaiting_takeoff' || d.phase === 'awaiting_return' ? d.phase :
      d.phase === 'fault' ? 'fault' :
      d.phase === 'loading' ? 'loading' :
      d.phase === 'takeoff' ? 'takeoff' :
      d.phase === 'enroute' ? 'enroute' :
      d.phase === 'delivering' || d.phase === 'hovering' ? 'hovering' :
      d.phase === 'returning' ? 'returning' :
      d.phase === 'landing' ? 'landing' :
      d.phase === 'charging' ? 'charging' :
      d.phase === 'manual' ? 'manual' : 'idle';

    const order = d.orderId ? state.orders.find((o) => o.id === d.orderId) : null;
    const destPort = order ? state.ports.get(order.to_port) : null;
    const pickupPort = order ? state.ports.get(order.from_port) : null;
    const preparingForFlight = ['loading', 'takeoff', 'awaiting_b', 'awaiting_takeoff'].includes(d.phase);
    const isPickupLeg =
      !!pickupPort &&
      (d.stage === 'to_pickup' ||
        (preparingForFlight &&
          d.stage !== 'to_dest' &&
          haversine(d.lat, d.lon, pickupPort.lat, pickupPort.lon) > 40));
    let rawDistToPickupM = 0;
    let rawDistToDestM = 0;
    if ((d.phase === 'enroute' || d.phase === 'manual' || preparingForFlight) && destPort) {
      if (isPickupLeg && pickupPort) {
        rawDistToPickupM = haversine(d.lat, d.lon, pickupPort.lat, pickupPort.lon);
        rawDistToDestM = rawDistToPickupM + haversine(pickupPort.lat, pickupPort.lon, destPort.lat, destPort.lon);
      } else {
        rawDistToDestM = haversine(d.lat, d.lon, destPort.lat, destPort.lon);
      }
    } else if (d.phase === 'returning') {
      const returnTarget = (d.toId ? state.ports.get(d.toId) : null) || d.home;
      if (returnTarget) {
        rawDistToDestM = haversine(d.lat, d.lon, returnTarget.lat, returnTarget.lon);
      }
    }
    const distToPickupM = rawDistToPickupM * DISTANCE_SCALE;
    const distToDestM = rawDistToDestM * DISTANCE_SCALE;
    const rawLegDistM = isPickupLeg ? rawDistToPickupM : rawDistToDestM;
    const legDistM = Math.round(rawLegDistM * DISTANCE_SCALE);
    const ts = state.timeScale || 1;
    const activeCruiseMps = getFleetCruiseMps();
    const etaSec = rawDistToDestM > 0 ? Math.max(1, Math.ceil(rawDistToDestM / (activeCruiseMps * ts))) : 0;
    const legEtaSec = rawLegDistM > 0 ? Math.max(1, Math.ceil(rawLegDistM / (activeCruiseMps * ts))) : 0;
    const prof = state.profiles.get(d.id);
    const stationDistM = d.home ? Math.round(haversine(d.home.lat, d.home.lon, d.lat, d.lon) * DISTANCE_SCALE) : 0;
    const cycles = Number(prof?.batteryCycles || 0);
    const isAged = cycles > 180;
    const yearSorties = Number(state.droneYearSorties?.get?.(d.id) || 0);
    const dynCost = calcDroneDynamicCost(resolveModelCostParam(prof?.model || d.model, state.modelCosts), yearSorties);
    const rangeKm = Number(((d.battery / 100) * FULL_BATTERY_RANGE_KM).toFixed(1));
    let parkedPort = null;
    if (
      d.phase === 'idle' ||
      d.phase === 'charging' ||
      d.phase === 'awaiting_b' ||
      d.phase === 'awaiting_takeoff' ||
      d.phase === 'awaiting_return' ||
      d.phase === 'landed' ||
      d.phase === 'fault'
    ) {
      let bestDist = 90;
      for (const port of state.ports.values()) {
        const dist = haversine(d.lat, d.lon, port.lat, port.lon);
        if (dist < bestDist) {
          bestDist = dist;
          parkedPort = port;
        }
      }
    }
    const locationName =
      d.phase === 'idle' ||
      d.phase === 'charging' ||
      d.phase === 'awaiting_b' ||
      d.phase === 'awaiting_takeoff' ||
      d.phase === 'awaiting_return' ||
      d.phase === 'landed' ||
      d.phase === 'fault'
        ? (parkedPort?.name || d.home?.name || d.home?.id || '机巢')
        : d.toId
        ? `飞往 ${state.ports.get(d.toId)?.name || d.toId}`
        : d.phase === 'manual'
        ? 'D岗人工驾驶空域'
        : '巡检空域';

    let planMeta = null;
    if (order) {
      const rawRouteM =
        (pickupPort ? haversine(d.lat, d.lon, pickupPort.lat, pickupPort.lon) : 0) +
        (pickupPort && destPort ? haversine(pickupPort.lat, pickupPort.lon, destPort.lat, destPort.lon) : 0);
      planMeta = {
        orderId: order.id,
        fromName: pickupPort?.name || order.from_port,
        toName: destPort?.name || order.to_port,
        routeDistM: Math.round(rawRouteM * DISTANCE_SCALE),
        estBatteryPct: Math.round(plannedBatteryUse(rawRouteM * 2)),
        etaTargetAt: order.etaTargetAt || null,
        etaSec,
        bConfirmed: !!order.bConfirmed,
        dispatchMode: order.dispatchMode || 'auto',
      };
    }
    const preflight = order && ['awaiting_b', 'awaiting_takeoff', 'loading'].includes(d.phase)
      ? preflightChecks(order, d)
      : null;

    if (preflight && planMeta) {
      planMeta.routeDistM = preflight.routeDistM;
      planMeta.estBatteryPct = preflight.estBatteryPct;
    }
    drones.push({
      id: d.id,
      lon: Number(d.lon.toFixed(7)),
      lat: Number(d.lat.toFixed(7)),
      alt: Number(d.alt.toFixed(2)),
      heading: Number(d.heading.toFixed(2)),
      status,
      stage: d.stage || null,
      orderId: d.orderId || null,
      legTarget: isPickupLeg ? 'pickup' : 'dest',
      distToPickupM: Math.round(distToPickupM),
      legDistM,
      legEtaSec,
      distToDestM: Math.round(distToDestM),
      etaSec,
      speedMps: Number((d.speedCur || 0).toFixed(1)),
      vz: Number((d.vz || 0).toFixed(1)),
      vx: Number((d.manLat || 0).toFixed(2)),
      manFwd: Number((d.manFwd || 0).toFixed(2)),
      accelNorm: Number((d.accelNorm || 0).toFixed(2)),
      bankNorm: Number((d.bankNorm || 0).toFixed(2)),
      cumDistM: Math.round((d.cumDistM || 0) * DISTANCE_SCALE),
      stationDistM,
      payloadLoaded: !!d.payloadLoaded,
      hatchLocked: d.hatchLocked !== false,
      offRoute: !!d.offRoute,
      nfzZoneId: d.nfzZone?.id || null,
      nfzZoneName: d.nfzZone?.name || null,
      detourActive: !!(d.detourActive && (status === 'enroute' || status === 'returning')),
      manual: !!d.manual,
      manualHolder: d.manualHolder || null,
      paused: !!d.paused,
      faultFrozen: !!d.faultFrozen,
      maintenanceFrozen: !!d.maintenanceFrozen,
      faultIncidentId: d.faultIncidentId || null,
      battery: Number(d.battery.toFixed(1)),
      rangeKm,
      model: prof?.model || d.model,
      maxPayloadKg: prof?.maxPayloadKg || 50,
      reviewStatus: prof?.reviewStatus || 'approved',
      homeId: d.home?.id || null,
      homeName: d.home?.name || null,
      locationName,
      weeklySlots: prof?.weeklySlots || '周一至周日 07:00-19:00',
      opsDays: prof?.opsDays || 0,
      ageYears: prof?.ageYears || 1.0,
      batteryCycles: cycles,
      isAged,
      airspaceZone: prof?.airspaceZone || '全区适飞走廊',
      radiusKm: prof?.radiusKm || 12.0,
      unitCost: dynCost.nextSortieCost,
      yearSorties,
      healthScore: prof?.healthScore || 95,
      lossScore: prof?.lossScore || 5,
      opsScore: prof?.opsScore || 94,
      lastMaint: prof?.lastMaint || '2026-11-20',
      insuranceExpiry: prof?.insuranceExpiry || '2027-06-30',
      uomRegistered: prof?.uomRegistered !== false,
      uomRegNo: prof?.uomRegNo || '',
      pilotCertified: prof?.pilotCertified !== false,
      pilotCertNo: prof?.pilotCertNo || '',
      totalFlights: prof?.totalFlights || 0,
      planMeta,
      preflight,
      task: d.taskId,
      landed: !!d.landedAway,
      fromId: d.fromId || null,
      toId: d.toId || null,
      legFrom: d.from ? [Number(d.from.lon.toFixed(7)), Number(d.from.lat.toFixed(7))] : null,
      legTo: d.to ? [Number(d.to.lon.toFixed(7)), Number(d.to.lat.toFixed(7))] : null,
      routeWaypoints: (status === 'enroute' || status === 'returning') && Array.isArray(d.waypoints)
        ? d.waypoints.map((p) => [Number(p.lon.toFixed(7)), Number(p.lat.toFixed(7))])
        : null,
      mergeIds: d.mergeIds || [],
      chainedOrderIds: Array.isArray(d.chainedOrders) ? d.chainedOrders.map((x) => x.orderId) : [],
    });
  }
  const avgElapsedMs = state.stats.matchCount > 0 ? Math.round(state.stats.totalMatchMs / state.stats.matchCount) : 1;
  const maxPayloadCap = getMaxApprovedPayloadKg();
  // 只截断历史单。多批同时待派时，旧批次和仍在执行的架次必须可操作。
  const replacements = [], active = [], history = [];
  for (const order of state.orders) {
    if (order.status === 'pending' && order.extra?.replacementFor) replacements.push(order);
    else if (['delivered', 'cancelled'].includes(order.status)) history.push(order);
    else active.push(order);
  }
  const historyLimit = Math.max(0, 64 - active.length - replacements.length);
  const enrichedOrders = [...replacements, ...active, ...history.slice(0, historyLimit)].map((o) => {
    const fp = state.ports.get(o.from_port);
    const tp = state.ports.get(o.to_port);
    const needsSplitConfirm =
      o.status === 'pending' && !o.extra?.splitGroupId && Number(o.weight_kg || 0) > maxPayloadCap;
    const suggestedBatches = needsSplitConfirm ? Math.max(2, Math.ceil(Number(o.weight_kg || 0) / Math.min(45, maxPayloadCap))) : 1;
    let chainStage = '待确认';
    if (o.status === 'delivered') chainStage = '已回单';
    else if (o.status === 'land_transfer') chainStage = '陆运接驳中（订单有效）';
    else if (o.status === 'weather_postponed') chainStage = o.reason || '气象顺延（待复飞）';
    else if (o.status === 'fault_pending') chainStage = '异常待处置';
    else if (state.drones.get(o.assignedDrone)?.mergeIds?.includes(o.id)) chainStage='拼单作业中';
    else if (o.status === 'in_flight') chainStage = '作业中';
    else if (o.status === 'awaiting_b') chainStage = '已派单（待D确认）';
    else if (o.status === 'assigned') chainStage = o.bConfirmed ? 'D已接单' : '已派单（备飞）';
    else if (o.status === 'cancelled') chainStage = '已取消';
    else if (needsSplitConfirm) chainStage = `超载待确认拆合 (${suggestedBatches}批次)`;
    else if (o.status === 'pending' && o.confirmStatus !== 'unconfirmed') {
      chainStage = pendingDispatchStage(o);
    }
    return {
      ...o,
      displayId: orderNumbers.displayId(o.id),
      sourceNumbers: orderNumbers.origins(o.extra),
      fromName: fp?.name || o.from_port,
      toName: tp?.name || o.to_port,
      needsSplitConfirm,
      suggestedBatches,
      maxPayloadCap,
      taskChainStage: chainStage,
    };
  });

  const mergePack = computeMergeSuggestions({ includeAll: true });
  return {
    ts: Date.now(),
    importedDroneIds: state.importedDroneIds,
    timeScale: state.timeScale,
    cruiseMps: getFleetCruiseMps(),
    autoConfirmOrders: state.autoConfirmOrders,
    defaultDispatchMode: state.defaultDispatchMode,
    fleetPolicy: { ...state.fleetPolicy },
    orderPoolOpen: state.orderPoolOpen,
    mergeProximityM: mergePack.proximityM,
    mergeMinBatteryPct: state.mergeMinBatteryPct,
    mergeMaxOrders: state.mergeMaxOrders,
    mergeGroups: mergeGroups(mergePack.suggestions),
    mergeSuggestions: mergePack.suggestions.slice(0, 6),
    count: drones.length,
    moving: drones.filter((x) => x.status === 'enroute' || x.status === 'returning' || x.status === 'manual').length,
    dispatched: state.stats.dispatched,
    completed: state.stats.completed,
    drones,
    orders: enrichedOrders,
    awaitingBOrders: state.orders.filter((o) => o.status === 'awaiting_b' && !state.drones.get(o.assignedDrone)?.faultIncidentId).map((o) => {
      const d = state.drones.get(o.assignedDrone);
      const prof = state.profiles.get(o.assignedDrone);
      const fp = state.ports.get(o.from_port);
      const tp = state.ports.get(o.to_port);
      return {
        id: o.id,
        displayId: orderNumbers.displayId(o.id),
        from_port: o.from_port,
        to_port: o.to_port,
        fromName: fp?.name || o.from_port,
        toName: tp?.name || o.to_port,
        weight_kg: o.weight_kg,
        combinedIds: d?.mergeIds?.length > 1 ? d.mergeIds.map(orderNumbers.displayId) :
          (o.extra?.originIds?.length > 1 ? orderNumbers.origins(o.extra) : []),
        combinedKg: o.extra?.flightWeightKg || o.weight_kg,
        droneId: o.assignedDrone,
        taskId: d?.taskId,
        model: prof?.model || d?.model || 'DJI T100S',
        serviceType: o.extra?.serviceType || 'lift',
        source: o.extra?.source || 'dispatch',
        receiverName: o.extra?.farmerName || o.extra?.receiverName || '彭城坝农户',
        cargoName: o.extra?.cargoName || o.extra?.material || o.extra?.crop || (o.extra?.serviceType === 'spray' ? '植保药液' : o.extra?.serviceType === 'spread' ? '农资化肥' : '生鲜农产'),
        ...preflightChecks(o, d),
        remainSec: 0,
        timedOut: false,
      };
    }),
    orderStats: {
      unconfirmed: state.orders.filter((o) => o.status === 'pending' && o.confirmStatus === 'unconfirmed').length,
      pending: state.orders.filter((o) => o.status === 'pending').length,
      assigned: state.orders.filter((o) => o.status === 'assigned' || o.status === 'in_flight' || o.status === 'awaiting_b').length,
      delivered: state.orders.filter((o) => o.status === 'delivered').length,
      total: state.orders.length,
    },
    weatherMeltdown: state.weatherMeltdown,
    noflyZones: state.noflyZones,
    alerts: state.alerts.slice(0, 12),
    matchMetrics: {
      lastElapsedMs: state.stats.lastElapsedMs || 1,
      avgElapsedMs,
      approvedCount: [...state.profiles.values()].filter((p) => p.reviewStatus === 'approved').length,
    },
    conflicts: state.conflicts || [],
    faultIncidents: state.faultIncidents,
    bConflictNotices: (state.bConflictNotices || []).filter((n) => Date.now() - n.ts < 120000).slice(0, 6),
  };
}

// ---- A 岗设备台账：双源建档录入 / 更新档案 / 准入判定 ----
function profileError(field, message, statusCode = 400) {
  return Object.assign(new Error(message), { field, statusCode });
}

function validatedProfileValues(payload) {
  const values = {};
  for (const field of [...Object.keys(profileText), ...Object.keys(profileNumbers)]) {
    if (!Object.hasOwn(payload, field)) continue;
    const raw = payload[field];
    const value = Object.hasOwn(profileNumbers, field) ? profileNumber(raw) : typeof raw === 'string' ? raw.trim() : raw;
    const error = profileFieldError(field, value);
    if (error) throw profileError(field, error);
    values[field] = value;
  }
  if (values.homePort && (!state.ports.has(values.homePort) || state.ports.get(values.homePort).role === 'standby')) {
    throw profileError('homePort', '请选择可用的常驻起降点');
  }
  return values;
}

function flightProfileFields(payload, defaults) {
  const result = {};
  if (payload.weeklySlots != null) {
    const roster = String(payload.weeklySlots).trim();
    if (roster.length > 48 || !parseRoster(roster)) {
      throw profileError('weeklySlots', '排班格式无效，例如「工作日 07:00-19:00」或「全周全天」');
    }
    result.weeklySlots = roster;
  }
  if (payload.airspaceZone != null) {
    const airspace = String(payload.airspaceZone).trim();
    if (airspace.length > 32 || !airspacePorts(airspace, state.ports)) {
      throw profileError('airspaceZone', '请选择有效的空域权限，指定起降点时最多支持 32 字符');
    }
    result.airspaceZone = airspace;
  }
  if (payload.serviceTypes != null) {
    const services = serviceTypes(payload.serviceTypes);
    if (!services) throw profileError('serviceTypes', '请至少选择一项服务类型');
    result.serviceTypes = services.join(',');
  }
  if (typeof payload.uomRegistered === 'boolean') {
    result.uomRegistered = payload.uomRegistered;
  }
  if (typeof payload.pilotCertified === 'boolean') {
    result.pilotCertified = payload.pilotCertified;
  }
  return { ...defaults, ...result };
}

function checkHomePermission(homePort, airspaceZone) {
  const permitted = airspacePorts(airspaceZone, state.ports);
  if (permitted?.size && !permitted.has(homePort)) {
    throw profileError('airspaceZone', `指定空域须包含常驻起降点 ${homePort}`);
  }
}

async function createDroneProfile(payload = {}, opts = {}) {
  const source = opts.source || 'a_manual';
  const values = validatedProfileValues(payload);
  const { pilotName, pilotPhone, model = deviceModels[0].name, radiusKm = 12.0, batteryCycles = 20, ageYears = 0.8 } = values;
  if (!pilotName) throw profileError('pilotName', '请填写飞手姓名');
  if (!pilotPhone) throw profileError('pilotPhone', '请填写飞手联系方式');

  const usablePorts = [...state.ports.values()].filter((port) => port.role !== 'standby');
  const home = state.ports.get(values.homePort) || usablePorts.find((port) => port.id === 'P04') || usablePorts[0];
  if (!home) throw profileError('homePort', '暂无可用的常驻起降点');
  const homePort = home.id;
  const maxPayloadKg = values.maxPayloadKg ?? deviceModels.find((item) => item.name === model)?.payload ?? (model.includes('30') ? 30 : 50);
  const { weeklySlots, airspaceZone, serviceTypes: services } = flightProfileFields(payload, {
    weeklySlots: '周一至周日 07:00-19:00', airspaceZone: '全区适飞走廊', serviceTypes: 'lift,spray,spread,patrol,downlink',
  });
  checkHomePermission(homePort, airspaceZone);
  const { insuranceExpiry = '', lastMaint = '', preferredRoutes = `${homePort} ↔ 全区骨干航线`, opsDays = 1 } = values;
  const uomRegNo = values.uomRegNo || '';
  const pilotCertNo = values.pilotCertNo || '';
  const uomRegistered = typeof payload.uomRegistered === 'boolean' ? payload.uomRegistered : true;
  const pilotCertified = typeof payload.pilotCertified === 'boolean' ? payload.pilotCertified : true;
  const unitCost = values.unitCost ?? defaultUnitCostForModel(model, maxPayloadKg);
  const healthScore = values.healthScore ?? Number(Math.max(55, Math.min(99, 98 - (batteryCycles / 300) * 28)).toFixed(1));
  const lossScore = Number((100 - healthScore).toFixed(1));
  const opsScore = values.opsScore ?? 92;
  const reviewStatus = 'pending';

  const mileageSince = new Date().toISOString();
  const requestedId = values.droneId?.toUpperCase();
  let droneId;
  let sequence = state.drones.size + 1;
  for (;;) {
    droneId = requestedId || `D${String(sequence++).padStart(2, '0')}`;
    if (state.drones.has(droneId) || state.profiles.has(droneId)) {
      if (requestedId) throw profileError('droneId', `无人机编号 ${droneId} 已存在`, 409);
      continue;
    }
    try {
      await transaction(async (tx) => {
        await tx(
          `INSERT INTO drone (id, model, status, battery_pct, battery_cycles, payload_kg, payload_cap_kg, endurance_min, home_vertiport, total_flights, extra)
           VALUES (?, ?, 'idle', 100.0, ?, 0.00, ?, 15, ?, 0, ?)`,
          [droneId, model.replace('DJI ', ''), batteryCycles, maxPayloadKg, homePort, JSON.stringify({ cumDistM: 0, mileageSince })]
        );
        await tx(
          `INSERT INTO drone_profile
           (drone_id,model,max_payload_kg,age_years,weekly_slots,ops_days,battery_cycles,insurance_expiry,last_maint,health_score,loss_score,ops_score,review_status,reject_reason,airspace_zone,radius_km,unit_cost,service_types,pilot_name,pilot_phone,home_port,preferred_routes,source,uom_registered,uom_reg_no,pilot_certified,pilot_cert_no)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [droneId, model, maxPayloadKg, ageYears, weeklySlots, opsDays,
            batteryCycles, insuranceExpiry, lastMaint, healthScore, lossScore, opsScore,
            reviewStatus, '', airspaceZone, radiusKm, unitCost, services,
            pilotName, pilotPhone, homePort, preferredRoutes, source,
            Number(uomRegistered), uomRegNo || (uomRegistered ? `UOM-SC-511381-${droneId}` : ''),
            Number(pilotCertified), pilotCertNo || (pilotCertified ? `CAAC-VLOS-5113-${droneId}` : '')]
        );
      });
      break;
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      if (requestedId) throw profileError('droneId', `无人机编号 ${droneId} 已存在`, 409);
    }
  }

  const prof = {
    droneId,
    model,
    maxPayloadKg,
    ageYears,
    weeklySlots,
    opsDays,
    batteryCycles,
    insuranceExpiry,
    lastMaint,
    healthScore,
    lossScore,
    opsScore,
    reviewStatus,
    rejectReason: '',
    airspaceZone,
    radiusKm,
    unitCost,
    serviceTypes: services,
    pilotName,
    pilotPhone,
    homePort,
    preferredRoutes,
    source,
    uomRegistered,
    uomRegNo: uomRegNo || (uomRegistered ? `UOM-SC-511381-${droneId}` : ''),
    pilotCertified,
    pilotCertNo: pilotCertNo || (pilotCertified ? `CAAC-VLOS-5113-${droneId}` : ''),
    totalFlights: 0,
  };
  state.profiles.set(droneId, prof);
  state.drones.set(droneId, {
    id: droneId,
    model,
    home,
    phase: 'idle',
    battery: 100,
    lon: home.lon,
    lat: home.lat,
    alt: 0,
    heading: 0,
    prog: 0,
    timer: 0,
    from: null,
    to: null,
    legM: 0,
    cumDistM: 0,
    mileageSince,
    payloadLoaded: false,
    hatchLocked: true,
    offRoute: false,
    manualHolder: null,
    taskId: null,
    orderId: null,
    dirty: true,
  });

  const srcLabel = source === 'miniapp_pilot' ? '小程序飞手端上报' : 'A岗手动录入';
  pushAlert('info', 'ASSET_PENDING', `${srcLabel}新设备 ${droneId} 待审核`, `飞手 ${pilotName} (${model} · ${maxPayloadKg}kg)，请 A 岗核验准入`, droneId);
  return { ok: true, droneId, profile: prof };
}

const profileColumns = {
  model: 'model', maxPayloadKg: 'max_payload_kg', ageYears: 'age_years', weeklySlots: 'weekly_slots',
  opsDays: 'ops_days', batteryCycles: 'battery_cycles', insuranceExpiry: 'insurance_expiry', lastMaint: 'last_maint',
  healthScore: 'health_score', lossScore: 'loss_score', opsScore: 'ops_score', airspaceZone: 'airspace_zone',
  radiusKm: 'radius_km', unitCost: 'unit_cost', serviceTypes: 'service_types', pilotName: 'pilot_name',
  pilotPhone: 'pilot_phone', homePort: 'home_port', preferredRoutes: 'preferred_routes',
  uomRegistered: 'uom_registered', uomRegNo: 'uom_reg_no', pilotCertified: 'pilot_certified', pilotCertNo: 'pilot_cert_no',
};

async function updateProfile({ droneId: id, ...payload }) {
  if (typeof id !== 'string' || !id.trim()) throw profileError('droneId', '缺少无人机编号');
  const cur = state.profiles.get(id);
  if (!cur) throw profileError('droneId', '设备不存在，请刷新台账', 404);
  const input = flightProfileFields(payload, validatedProfileValues(payload));
  const fields = Object.keys(profileColumns).filter((key) => Object.hasOwn(input, key) && input[key] !== cur[key]);
  if (!fields.length) return { ok: true, profile: cur };

  const changes = Object.fromEntries(fields.map((key) => [key, input[key]]));
  await transaction(async (tx) => {
    if (changes.homePort || changes.airspaceZone) {
      const [stored] = await tx('SELECT home_port, airspace_zone FROM drone_profile WHERE drone_id=? FOR UPDATE', [id]);
      if (!stored) throw profileError('droneId', '设备不存在，请刷新台账', 404);
      checkHomePermission(changes.homePort ?? stored.home_port, changes.airspaceZone ?? stored.airspace_zone);
    }
    const result = await tx(
      `UPDATE drone_profile SET ${fields.map((key) => `${profileColumns[key]}=?`).join(',')} WHERE drone_id=?`,
      [...fields.map((key) => (typeof changes[key] === 'boolean' ? Number(changes[key]) : changes[key])), id]
    );
    if (!result.affectedRows) throw profileError('droneId', '设备不存在，请刷新台账', 404);
    const mirrored = {
      ...(changes.model !== undefined ? { model: changes.model.replace('DJI ', '') } : {}),
      ...(changes.maxPayloadKg !== undefined ? { payload_cap_kg: changes.maxPayloadKg } : {}),
      ...(changes.batteryCycles !== undefined ? { battery_cycles: changes.batteryCycles } : {}),
      ...(changes.homePort !== undefined ? { home_vertiport: changes.homePort } : {}),
    };
    const columns = Object.keys(mirrored);
    if (columns.length) {
      await tx(`UPDATE drone SET ${columns.map((column) => `${column}=?`).join(',')} WHERE id=?`, [...Object.values(mirrored), id]);
    }
  });
  const next = { ...(state.profiles.get(id) ?? cur), ...changes };
  state.profiles.set(id, next);
  const d = state.drones.get(id);
  if (d) {
    if (changes.model !== undefined) d.model = changes.model;
    if (changes.homePort !== undefined) d.home = state.ports.get(changes.homePort) ?? d.home;
  }

  return { ok: true, profile: next };
}

async function judgeProfile(droneId, decision, reason, writeReviewAudit) {
  const rejectReason = decision === 'rejected' && typeof reason === 'string' ? reason.trim() : '';
  if (!['approved', 'rejected'].includes(decision)) {
    throw Object.assign(new Error('审核决定只能为通过或驳回'), { statusCode: 400 });
  }
  if (decision === 'rejected' && (!rejectReason || [...rejectReason].length > 120)) {
    throw Object.assign(new Error('请填写 1–120 字的驳回原因'), { statusCode: 400 });
  }
  if (typeof droneId !== 'string' || !state.profiles.has(droneId)) {
    throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
  }
  if (state.profiles.get(droneId)?.reviewStatus === decision) {
    throw Object.assign(new Error(decision === 'approved' ? '该设备已通过准入，无需重复通过' : '该设备当前已处于驳回状态'), { statusCode: 409 });
  }
  if (state.reviewingDrones.has(droneId)) throw dispatchConflict('该设备正在审核');
  state.reviewingDrones.add(droneId);
  try {
    await transaction(async (tx) => {
      const updated = await tx('UPDATE drone_profile SET review_status=?, reject_reason=? WHERE drone_id=?', [decision, rejectReason, droneId]);
      if (!updated.affectedRows) throw Object.assign(new Error('设备档案不存在'), { statusCode: 404 });
      await writeReviewAudit(tx, { decision, rejectReason });
    });
  } finally {
    state.reviewingDrones.delete(droneId);
  }
  const profile = { ...state.profiles.get(droneId), reviewStatus: decision, rejectReason };
  state.profiles.set(droneId, profile);
  if (decision === 'approved') {
    pushAlert('info', 'ASSET_APPROVE', `A岗已准入 ${droneId} (${profile.pilotName || '飞手'})`, '已正式进入 C 岗运力池并参与五约束撮合', droneId);
  } else {
    pushAlert('warn', 'ASSET_REJECT', `A岗驳回 ${droneId} 准入申请`, rejectReason, droneId);
  }
  return { ok: true, profile };
}

function getPilotDevices({ phone = '', droneId = '' } = {}) {
  const all = [...state.profiles.values()];
  const filtered = all.filter((p) => {
    if (droneId && p.droneId.toUpperCase() !== droneId.trim().toUpperCase()) return false;
    if (phone && !String(p.pilotPhone || '').includes(phone.trim())) return false;
    return true;
  });
  return filtered.map((p) => {
    const d = state.drones.get(p.droneId);
    const cycles = Number(p.batteryCycles || 0);
    const canAcceptOrders = p.reviewStatus === 'approved' && d?.phase === 'idle' && !d.faultFrozen && !d.maintenanceFrozen;
    return {
      droneId: p.droneId, model: p.model, homePort: p.homePort, radiusKm: p.radiusKm,
      maxPayloadKg: p.maxPayloadKg, batteryCycles: cycles, healthScore: p.healthScore,
      pilotName: p.pilotName, pilotPhone: p.pilotPhone?.replace(/^(\d{3})\d{4}/, '$1****'),
      reviewStatus: p.reviewStatus, rejectReason: p.rejectReason,
      liveStatus: d?.phase || 'idle',
      battery: d ? Number(d.battery.toFixed(1)) : 100,
      canAcceptOrders,
      eligibilityText:
        p.reviewStatus === 'approved'
          ? (canAcceptOrders ? '已准入 · 可正常接单' : '设备忙碌或停运 · 暂不可接单')
          : p.reviewStatus === 'rejected'
          ? `未通过审核 · 不可接单`
          : '待 A 岗人工审核中 · 暂不可接单',
      maintHint:
        cycles > 180
          ? `电池循环 ${cycles}/300 超 60%，已进入老年机降权名单，建议换电`
          : p.healthScore < 85
          ? '健康分偏低，建议近期安排例行维保'
          : '健康状态良好',
    };
  });
}

function getLedger() {
  return [...state.profiles.values()].map((p) => {
    const d = state.drones.get(p.droneId);
    const comp = checkProfileCompleteness(p, state.ports);
    return {
      ...p,
      completenessPct: comp.pct,
      missingFields: comp.missing,
      liveStatus: d?.phase || 'idle',
      battery: d ? Number(d.battery.toFixed(1)) : 100,
      cumDistKm: Number((((d?.cumDistM || 0) * DISTANCE_SCALE) / 1000).toFixed(2)),
    };
  });
}

async function start() {
  await orderNumbers.restoreNumbers(query);
  await loadDispatchControl();
  await loadStatic({ recoverOrphans: true });
  log.info({ ports: state.ports.size, drones: state.drones.size }, 'simulation loaded');

  let last = Date.now();
  let lastAux = 0;
  let lastRefresh = state.loadedAt;
  let refreshing = false;
  const jobs = new Set();
  function track(work, message) {
    const job = work.catch((err) => log.error({ err }, message)).finally(() => jobs.delete(job));
    jobs.add(job);
  }
  const timer = setInterval(() => {
    const now = Date.now();
    const dt = Math.min(1, (now - last) / 1000);
    last = now;

    for (const d of state.drones.values()) step(d, dt);
    state.lastTickAt = now;

    if (now - lastAux >= 250) {
      lastAux = now;
      checkOperationalTimers(now);
      if (AUTO_GEN_ORDERS) track(maybeNewOrder(), 'automatic order generation failed');
      track(tryDispatch(), 'automatic dispatch failed');

      if (!refreshing && now - lastRefresh >= REFRESH_MS) {
        lastRefresh = now;
        refreshing = true;
        track(loadStatic().finally(() => { refreshing = false; }), 'simulation refresh failed');
      }
      track(persist(), 'simulation persistence failed');
      track(recordTelemetry(), 'telemetry recording failed');
      if (!state.lastConflictAt || now - state.lastConflictAt > 500) {
        state.lastConflictAt = now;
        detectConflicts();
      }
    }
  }, 50);
  return async (requestsDrained) => {
    clearInterval(timer);
    await Promise.all([requestsDrained, ...jobs]);
    await drainPendingRecoveries();
  };
}

module.exports = {
  importPoolDrones,
  setConfirmMode,
  setMergeRules,
  loadDispatchControl,
  loadZones,
  refreshDispatchCostModel,
  loadStatic,
  refreshOpenOrders,
  recoverInterruptedOrder,
  recordTelemetry,
  persist,
  snapshot,
  createDroneProfile,
  updateProfile,
  judgeProfile,
  getPilotDevices,
  getLedger,
  start,
};
