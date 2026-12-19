const { query, testConnection } = require('../db');
const sim = require('../sim');
const { advanceWeatherOrder } = require('../sim/physics_loop');
const { getFullAnalytics, getOperationalMonitor, getDroneHealthProfile } = require('../analytics');
const { writeAuditLog } = require('../d_service');
const { maskPhone } = require('../miniapp_users');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');

const log = logger.child({ module: 'simulation-api' });

async function getConfig() {
  const rows = await query('SELECT `key`, value FROM config');
  const out = {};
  for (const r of rows) {
    let v = r.value;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        /* 保持字符串 */
      }
    }
    out[r.key] = v;
  }
  return out;
}

function createSimOpsRoutes({ getStreamStats }) {
  const getRoutes = {
    '/api/health': async () => {
      const v = await testConnection();
      return { ok: true, mysql: v.v, charset: v.cs, uptime: process.uptime() };
    },

    '/api/config': async () => ({ config: await getConfig() }),

    '/api/overview': async () => {
      const rows = await query(`
        SELECT
          (SELECT COUNT(*) FROM drone)                                    AS drone_total,
          (SELECT COUNT(*) FROM drone WHERE status='enroute')             AS drone_flying,
          (SELECT COUNT(*) FROM drone WHERE status IN ('idle','charging'))AS drone_idle,
          (SELECT COUNT(*) FROM delivery_order WHERE status='pending')    AS order_pending,
          (SELECT COUNT(*) FROM delivery_order WHERE status='in_flight')  AS order_inflight,
          (SELECT COUNT(*) FROM delivery_order WHERE status='delivered')  AS order_delivered,
          (SELECT COUNT(*) FROM delivery_order)                           AS order_total,
          (SELECT COUNT(*) FROM event_log WHERE ts >= NOW() - INTERVAL 1 HOUR) AS event_1h
      `);
      return { overview: rows[0], ts: Date.now() };
    },

    '/api/vertiports': async () => {
      const rows = await query(
        'SELECT id, name, village_id, poi_type, lon, lat, alt_m, role, capacity, status FROM vertiport ORDER BY id'
      );
      return { vertiports: rows };
    },

    '/api/villages': async () => {
      const rows = await query(
        'SELECT id, name, level, lon, lat, visible FROM village WHERE visible = 1 AND lon IS NOT NULL ORDER BY id'
      );
      return { villages: rows };
    },

    '/api/drones': async () => {
      const rows = await query(
        `SELECT id, model, status, battery_pct, payload_kg, home_vertiport, current_task_id, updated_at
         FROM drone ORDER BY id`
      );
      return { drones: rows };
    },

    /** 运力池：按状态分组 */
    '/api/capacity': async () => {
      const byStatus = await query(
        `SELECT status, COUNT(*) AS count, ROUND(AVG(battery_pct),1) AS avg_battery,
                ROUND(SUM(payload_kg),1) AS total_payload
         FROM drone GROUP BY status`
      );
      const [[totals]] = [
        await query(
          `SELECT COUNT(*) AS total, ROUND(AVG(battery_pct),1) AS avg_battery,
                  SUM(CASE WHEN status IN ('idle','charging') THEN 1 ELSE 0 END) AS available
           FROM drone`
        ),
      ];
      return { totals: totals[0], byStatus };
    },

    '/api/events': async ({ limit: requestedLimit = 20 }) => {
      const limit = Math.min(requestedLimit, 100);
      const rows = await query(
        `SELECT id, ts, drone_id, task_id, kind, severity, payload
         FROM event_log ORDER BY ts DESC LIMIT ${limit}`
      );
      return { events: rows };
    },

    // 回放：取最近 N 分钟的遥测，按秒聚合成帧
    '/api/replay': async ({ sec: requestedSeconds = 300 }) => {
      const sec = Math.min(requestedSeconds, 1800);
      const rows = await query(
        `SELECT drone_id, UNIX_TIMESTAMP(ts) AS t, lon, lat, alt_m, speed_mps, battery
         FROM telemetry_1s
         WHERE ts >= NOW() - INTERVAL ? SECOND
         ORDER BY ts ASC
         LIMIT 40000`,
        [sec]
      ).catch((err) => {
        log.warn({ err }, 'telemetry replay query failed');
        return [];
      });
      const byT = new Map();
      for (const r of rows) {
        const t = Number(r.t) * 1000;
        if (!byT.has(t)) byT.set(t, []);
        byT.get(t).push({
          id: r.drone_id,
          lon: Number(r.lon),
          lat: Number(r.lat),
          alt: Number(r.alt_m),
          heading: 0,
          status: Number(r.speed_mps) > 0 ? 'enroute' : 'idle',
          battery: Number(r.battery),
        });
      }
      const frames = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([ts, drones]) => ({ ts, drones }));
      const events = await query(
        `SELECT id, UNIX_TIMESTAMP(ts) AS t, drone_id, kind, severity, payload
         FROM event_log WHERE ts >= NOW() - INTERVAL ? SECOND ORDER BY ts ASC LIMIT 300`,
        [sec]
      ).catch((err) => {
        log.warn({ err }, 'event replay query failed');
        return [];
      });
      return {
        frames,
        seconds: sec,
        events: events.map((e) => ({
          id: e.id,
          ts: Number(e.t) * 1000,
          droneId: e.drone_id,
          kind: e.kind,
          severity: Number(e.severity) || 1,
          payload: e.payload,
        })),
      };
    },

    '/api/snapshot': async () => sim.snapshot(),

    '/api/admin/debug/snapshot': async () => sim.snapshot(),

    '/api/zones': async () => ({ zones: sim.state.noflyZones }),

    '/api/a/ledger': async () => ({ devices: sim.getLedger() }),

    '/api/a/monitor': async () => getOperationalMonitor({
      query, simState: sim.state, stream: getStreamStats(),
    }),

    '/api/b/maint-advice': async () => {
      const an = await getFullAnalytics({ query, simState: sim.state });
      return { advice: an.forB || [] };
    },

    '/api/pilot/my-devices': async ({ phone = '', droneId = '' }) => ({
      devices: sim.getPilotDevices({ phone, droneId }),
    }),
  };

  const postRoutes = {
    // 改派：弃单重新分配
    '/api/orders/redispatch': async (body) => {
      const r = await sim.redispatch(body.orderId);
      await writeAuditLog({
        query,
        actor: 'C岗调度',
        actionType: 'order_redispatch',
        targetId: body.orderId,
        summary: `订单 ${body.orderId} 执行改派补派`,
      });
      return r;
    },

    // 冲突处置：descend 降高 / avoid 避让 / hold 悬停
    '/api/conflict/resolve': async ({ a, b, action = 'descend' }) => sim.resolveConflict(a, b, action),

    // C 岗推送空域冲突告警给 D 岗
    '/api/conflict/push-b': async ({ a, b }) => {
      const r = sim.pushConflictToB(a, b);
      await writeAuditLog({
        query,
        actor: 'C岗调度',
        actionType: 'conflict_push_b',
        targetId: `${a}-${b}`,
        summary: `C岗向D岗推送空域冲突告警：${a} ↔ ${b}`,
      });
      return r;
    },

    // 演示用：把一架在飞的机电池打到 8%，触发弃单
    '/api/demo/abort': async () => sim.injectAbort(),

    // 演示用：注入一次近距离冲突
    '/api/demo/conflict': async () => sim.injectConflict(),

    // 手动接管：{droneId, on:true/false} 或 {droneId, heading, speed, climb}
    '/api/drone/manual': async (body) => sim.manualControl(body.droneId, body),

    // 仿真倍速切换：{ scale: 1 | 2 | 3 }
    '/api/sim/speed': async (body) => sim.setTimeScale(body?.scale),

    // 地面指令：return 返航 / land 原地降落 / reroute 切换至指定航线站点
    '/api/drone/cmd': async ({ droneId, cmd, source, toPort }) =>
      sim.droneCommand(droneId, cmd, { source: source || 'B', toPort }),

    '/api/b/confirm': async ({ orderId, actor, taskId }, _req, _res, user) => {
      const requested = actor === 'C' ? 'C' : 'B';
      const perms = Array.isArray(user?.permissions) ? user.permissions : [];
      if (!user?.isSuper && !perms.includes(requested === 'B' ? 'D' : requested)) {
        throw new AppError(`当前账号无权以 ${requested} 岗身份执行放行`, 403);
      }
      return sim.confirmByB(orderId, requested, taskId);
    },

    '/api/b/fleet-policy': async (body) => {
      const r = sim.setFleetPolicy(body || {});
      await writeAuditLog({
        query,
        actor: 'D岗作业',
        actionType: 'fleet_policy',
        targetId: 'global',
        summary: `更新机队策略：低电自动返航=${r.fleetPolicy.autoLowBatteryReturn ? '开' : '关'}(${r.fleetPolicy.lowBatteryThresholdPct}%) · 完单归巢=${r.fleetPolicy.returnHomeAfterDelivery ? '开' : '关'} · 速度=${r.fleetPolicy.cruiseSpeedMode}`,
      });
      return r;
    },

    '/api/b/fleet-cmd': async ({ action }) => {
      const r = await sim.fleetBatchCommand(action);
      await writeAuditLog({
        query,
        actor: 'D岗作业',
        actionType: 'fleet_batch_cmd',
        targetId: action,
        summary: r.note || `机队群控：${action}（影响 ${r.count} 架）`,
      });
      return r;
    },

    '/api/demo/fault': async (body) => sim.injectFault(body?.droneId),

    '/api/fault/c-action': async ({ incidentId }) => {
      const r = await sim.handleFaultCAction(incidentId);
      if (r.duplicate) return r;
      await writeAuditLog({
        query,
        actor: 'C岗调度',
        actionType: 'fault_c_freeze',
        targetId: incidentId,
        summary: `C岗标记故障单 ${incidentId} 为异常待处置，冻结 ${r.incident?.droneId} 并通知 D 岗就近返航`,
      });
      return r;
    },

    '/api/fault/b-action': async ({ incidentId, action }) => {
      const r = await sim.handleFaultBAction(incidentId, action);
      if (r.duplicate) return r;
      await writeAuditLog({
        query,
        actor: 'D岗作业',
        actionType: `fault_b_${action}`,
        targetId: incidentId,
        summary: `D岗执行故障处置 ${action}（单号 ${incidentId} / 机体 ${r.incident?.droneId}）`,
      });
      return r;
    },

    '/api/weather/issue': ({ incidentId }) => advanceWeatherOrder('issue', incidentId),
    '/api/weather/plan': ({ incidentId }) => advanceWeatherOrder('plan', incidentId),
    '/api/weather/publish': ({ incidentId }) => advanceWeatherOrder('publish', incidentId),
    '/api/weather/meltdown': async (body) => sim.setWeatherMeltdown(!!body?.active, body?.reason),

    '/api/a/drone/create': async (body) => {
      const r = await sim.createDroneProfile(body || {}, { source: 'a_manual' });
      await writeAuditLog({
        query,
        actor: 'A岗运营',
        actionType: 'drone_create',
        targetId: r.droneId,
        summary: `A岗录入无人机与飞手 ${r.droneId}（进入待审核）`,
      });
      return r;
    },

    '/api/a/push-peak-alert': async (body) => {
      const slot = String(body?.slot || '16-20时直播高峰').slice(0, 32);
      const count = Number(body?.count || 20);
      const title = `📈 直播洪峰流量预警：${slot}（${count} 单/时段）`;
      const detail = '超出历史同期洪峰阈值，A 岗已自动推送至 C 岗调度与 B 岗运营，请提前调度备机前置布防';
      const item = {
        id: 'PEAK-' + String(Date.now()).slice(-6),
        ts: Date.now(),
        level: 'warn',
        kind: 'LIVE_PEAK_ALERT',
        title,
        detail,
        droneId: null,
        orderId: null,
      };
      sim.state.alerts.unshift(item);
      if (sim.state.alerts.length > 30) sim.state.alerts.pop();
      await writeAuditLog({
        query,
        actor: 'A岗分析',
        actionType: 'live_peak_alert',
        targetId: slot,
        summary: title,
      });
      return { ok: true, alert: item };
    },

    '/api/pilot/register': async (body, req, res, user) => {
      const payload = {
        ...(body || {}),
        pilotName: String(body?.pilotName || user.name || '').trim(),
        pilotPhone: String(body?.pilotPhone || user.phone || '').trim(),
      };
      const r = await sim.createDroneProfile(payload, { source: 'miniapp_pilot' });
      await writeAuditLog({
        query,
        actor: payload.pilotName || '飞手端',
        actionType: 'pilot_register',
        targetId: r.droneId,
        summary: `小程序飞手注册上报 ${r.droneId}（进入待审核）`,
        meta: { userId: user.id, phone: maskPhone(payload.pilotPhone) },
      });
      return r;
    },

    '/api/a/drone/save': async (body) => sim.updateProfile(body || {}),

    '/api/a/drone/judge': async (body) => sim.judgeProfile(
      body?.droneId, body?.decision, body?.reason, (tx, { decision, rejectReason }) => writeAuditLog({
        query: tx,
        required: true,
        actor: 'A岗运营',
        actionType: 'drone_judge',
        targetId: body.droneId,
        summary: `审核设备 ${body.droneId}：${decision === 'approved' ? '通过准入' : '驳回（' + rejectReason + '）'}`,
      })
    ),

    '/api/zones/toggle': async (body) => {
      const r = await sim.manageZone('toggle', body || {});
      await writeAuditLog({ query, actor: 'B岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `切换空域禁飞区 ${body?.id || ''} 状态` });
      return r;
    },
    '/api/zones/add': async (body) => {
      const r = await sim.manageZone('add', body || {});
      await writeAuditLog({ query, actor: 'B岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `新增空域禁飞区 ${r.zone?.name || ''}` });
      return r;
    },
    '/api/zones/update': async (body) => {
      const r = await sim.manageZone('update', body || {});
      await writeAuditLog({ query, actor: 'B岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `更新管控空域 ${r.zone?.id || ''} 为「${r.zone?.name || ''}」（半径 ${r.zone?.radiusM || ''}m）` });
      return r;
    },
    '/api/zones/remove': async (body) => {
      const r = await sim.manageZone('remove', body || {});
      await writeAuditLog({ query, actor: 'B岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `移除管控空域 ${r.removed?.name || body?.id || ''} (${body?.id || ''})` });
      return r;
    },
  };

  function handleDroneHealth({ droneId }) {
    return getDroneHealthProfile({ query, simState: sim.state, droneId });
  }

  return { getRoutes, postRoutes, handleDroneHealth };
}

module.exports = { createSimOpsRoutes };
