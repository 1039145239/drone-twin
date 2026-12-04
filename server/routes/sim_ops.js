const { query, testConnection } = require('../db');
const sim = require('../sim');
const { getFullAnalytics, getOperationalMonitor, getDroneHealthProfile } = require('../analytics');
const { writeAuditLog } = require('../d_service');
const { requireAuthUser, maskPhone } = require('../miniapp_users');
const { requireAdminAuth } = require('../admin_auth');
const { json } = require('../middleware/http_utils');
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

    '/api/events': async (url) => {
      const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
      const rows = await query(
        `SELECT id, ts, drone_id, task_id, kind, severity, payload
         FROM event_log ORDER BY ts DESC LIMIT ${limit}`
      );
      return { events: rows };
    },

    // 回放：取最近 N 分钟的遥测，按秒聚合成帧
    '/api/replay': async (url) => {
      const sec = Math.min(Number(url.searchParams.get('sec') || 300), 1800);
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

    '/api/pilot/my-devices': async (url) => ({
      devices: sim.getPilotDevices({
        phone: url.searchParams.get('phone') || '',
        droneId: url.searchParams.get('droneId') || '',
      }),
    }),
  };

  const postRoutes = {
    // 改派：弃单重新分配
    '/api/orders/redispatch': async (body) => {
      if (!body.orderId) throw new AppError('缺少 orderId');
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
    '/api/conflict/resolve': async (body) => {
      if (!body.a || !body.b) throw new AppError('缺少冲突机对');
      return sim.resolveConflict(body.a, body.b, body.action || 'descend');
    },

    // 演示用：把一架在飞的机电池打到 8%，触发弃单
    '/api/demo/abort': async () => sim.injectAbort(),

    // 演示用：注入一次近距离冲突
    '/api/demo/conflict': async () => sim.injectConflict(),

    // 手动接管：{droneId, on:true/false} 或 {droneId, heading, speed, climb}
    '/api/drone/manual': async (body) => {
      if (!body.droneId) throw new AppError('缺少 droneId');
      return sim.manualControl(body.droneId, body);
    },

    // 仿真倍速切换：{ scale: 1 | 2 | 3 }
    '/api/sim/speed': async (body) => sim.setTimeScale(body?.scale),

    // 地面指令：return 返航 / land 原地降落
    '/api/drone/cmd': async (body) => {
      if (!body.droneId) throw new AppError('缺少 droneId');
      if (!body.cmd) throw new AppError('缺少 cmd');
      return sim.droneCommand(body.droneId, body.cmd, { source: body.source || 'B' });
    },

    '/api/b/confirm': async (body) => {
      if (!body.orderId) throw new AppError('缺少 orderId');
      return sim.confirmByB(body.orderId, body.actor || 'B', body.taskId);
    },

    '/api/demo/fault': async (body) => sim.injectFault(body?.droneId),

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

    '/api/pilot/register': async (body, req) => {
      const { user } = await requireAuthUser(query, req);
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
      await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `切换空域禁飞区 ${body?.id || ''} 状态` });
      return r;
    },
    '/api/zones/add': async (body) => {
      const r = await sim.manageZone('add', body || {});
      await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `新增空域禁飞区 ${r.zone?.name || ''}` });
      return r;
    },
    '/api/zones/update': async (body) => {
      const r = await sim.manageZone('update', body || {});
      await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: r.zone?.id || '', summary: `更新管控空域 ${r.zone?.id || ''} 为「${r.zone?.name || ''}」（半径 ${r.zone?.radiusM || ''}m）` });
      return r;
    },
    '/api/zones/remove': async (body) => {
      const r = await sim.manageZone('remove', body || {});
      await writeAuditLog({ query, actor: 'D岗运营', actionType: 'zone_manage', targetId: body?.id || '', summary: `移除管控空域 ${r.removed?.name || body?.id || ''} (${body?.id || ''})` });
      return r;
    },
  };

  async function handleDroneHealth(path, req, res) {
    await requireAdminAuth(query, req, ['A']);
    let droneId;
    try {
      droneId = decodeURIComponent(path.slice('/api/a/health/'.length));
    } catch {
      throw new AppError('设备编号无效');
    }
    return json(res, 200, await getDroneHealthProfile({ query, simState: sim.state, droneId }));
  }

  return { getRoutes, postRoutes, handleDroneHealth };
}

module.exports = { createSimOpsRoutes };
