const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');

const log = logger.child({ module: 'sse' });
const SESSION_CHECK_MS = 1000;
const STREAM_AUTH_LEASE_MS = 2 * SESSION_CHECK_MS;

const STATIC_DRONE_KEYS = [
  'reviewStatus',
  'model',
  'maxPayloadKg',
  'homeId',
  'homeName',
  'locationName',
  'weeklySlots',
  'opsDays',
  'ageYears',
  'batteryCycles',
  'isAged',
  'airspaceZone',
  'radiusKm',
  'unitCost',
  'yearSorties',
  'healthScore',
  'lossScore',
  'opsScore',
  'lastMaint',
  'insuranceExpiry',
  'totalFlights',
  'planMeta',
  'task',
];

function pickKeys(obj, keys) {
  const out = { id: obj.id };
  for (const k of keys) out[k] = obj[k];
  return out;
}

function omitKeys(obj, keys) {
  const omit = new Set(keys);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!omit.has(k)) out[k] = v;
  }
  return out;
}

function buildTelemetryFrame(snap) {
  return {
    type: 'telemetry',
    ts: snap.ts,
    timeScale: snap.timeScale,
    cruiseMps: snap.cruiseMps,
    count: snap.count,
    moving: snap.moving,
    dispatched: snap.dispatched,
    completed: snap.completed,
    conflicts: snap.conflicts,
    matchMetrics: snap.matchMetrics,
    drones: (snap.drones || []).map((d) => omitKeys(d, STATIC_DRONE_KEYS)),
  };
}

function buildStateFrame(snap) {
  return {
    type: 'state',
    ts: snap.ts,
    importedDroneIds: snap.importedDroneIds,
    autoConfirmOrders: snap.autoConfirmOrders,
    defaultDispatchMode: snap.defaultDispatchMode,
    fleetPolicy: snap.fleetPolicy,
    orderPoolOpen: snap.orderPoolOpen,
    mergeProximityM: snap.mergeProximityM,
    mergeMinBatteryPct: snap.mergeMinBatteryPct,
    mergeMaxOrders: snap.mergeMaxOrders,
    mergeGroups: snap.mergeGroups,
    mergeSuggestions: snap.mergeSuggestions,
    orders: snap.orders,
    awaitingBOrders: snap.awaitingBOrders,
    orderStats: snap.orderStats,
    weatherMeltdown: snap.weatherMeltdown,
    noflyZones: snap.noflyZones,
    alerts: snap.alerts,
    faultIncidents: snap.faultIncidents,
    bConflictNotices: snap.bConflictNotices,
    droneMeta: (snap.drones || []).map((d) => pickKeys(d, STATIC_DRONE_KEYS)),
  };
}

function stateSignature(stateFrame) {
  const { ts: _ts, ...rest } = stateFrame;
  return JSON.stringify(rest);
}

function createStreamHandlers({
  sim, query, requireAdminAuth, resolveAuthUser, liveAdminSessionTokens, liveMiniappSessionTokens,
}) {
  const sseClients = new Map();
  const miniappSseClients = new Map();
  let lastSseFrameAt = 0;
  let lastStateSig = '';
  let lastStateSentAt = 0;
  let stopping = false;
  let broadcastTimer;
  let sessionTimer;
  let checking = false;

  function writeSseFrame(res, frame) {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    res.write(frame, (error) => {
      if (!error) {
        lastSseFrameAt = Date.now();
      } else if (!res.destroyed) {
        log.warn({ err: error, requestId: res.req?.requestId }, 'SSE write failed');
        res.destroy();
      }
    });
  }

  function openStream(req, res, clients, token, initialFrame, takeOver) {
    if (res.destroyed) return;
    if (stopping) throw new AppError('服务正在停止', 503);
    const data = JSON.stringify(initialFrame);
    takeOver?.();
    res.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    writeSseFrame(res, `data: ${data}\n\n`);
    clients.set(res, { token, validUntil: Date.now() + STREAM_AUTH_LEASE_MS });
    res.once('close', () => clients.delete(res));
    res.on('error', (err) => {
      log.warn({ err, requestId: req.requestId }, 'SSE response failed');
      res.destroy();
    });
  }

  async function handleAdminStream(req, res, takeOver) {
    const session = await requireAdminAuth(query, req, []);
    openStream(req, res, sseClients, session.token, sim.snapshot(), takeOver);
  }

  async function handleMiniappStream(tok, req, res, takeOver) {
    const fakeReq = tok ? { headers: { authorization: `Bearer ${tok}` } } : req;
    const authUser = await resolveAuthUser(query, fakeReq);
    if (!authUser) throw new AppError('请先登录小程序账号', 401, { code: 'UNAUTHORIZED' });
    req.userId = authUser.user.id;
    openStream(req, res, miniappSseClients, authUser.token, { ts: Date.now(), drones: sim.snapshot().drones }, takeOver);
  }

  function closeStream(clients, res) {
    clients.delete(res);
    const socket = res.socket;
    res.end(() => socket?.end());
  }

  async function checkSessions(clients, liveTokens) {
    const snapshot = [...clients];
    if (!snapshot.length) return;
    const started = Date.now();
    let allowed;
    try {
      allowed = await liveTokens(query, [...new Set(snapshot.map(([, session]) => session.token))]);
    } catch (err) {
      log.warn({ err }, 'SSE session check failed');
    }
    for (const [res, session] of snapshot) {
      if (!clients.has(res)) continue;
      if (allowed?.has(session.token)) session.validUntil = started + STREAM_AUTH_LEASE_MS;
      else closeStream(clients, res);
    }
  }

  async function revalidateStreams() {
    const now = Date.now();
    for (const clients of [sseClients, miniappSseClients]) {
      for (const [res, session] of clients) {
        if (session.validUntil <= now) closeStream(clients, res);
      }
    }
    if (checking) return;
    checking = true;
    try {
      await Promise.all([
        checkSessions(sseClients, liveAdminSessionTokens),
        checkSessions(miniappSseClients, liveMiniappSessionTokens),
      ]);
    } finally {
      checking = false;
    }
  }

  function startSseBroadcast() {
    if (broadcastTimer) return;
    sessionTimer = setInterval(() => void revalidateStreams(), SESSION_CHECK_MS);
    broadcastTimer = setInterval(() => {
      if (sseClients.size === 0 && miniappSseClients.size === 0) return;
      const snap = sim.snapshot();
      if (sseClients.size > 0) {
        const now = Date.now();
        const telemetryPayload = `event: telemetry\ndata: ${JSON.stringify(buildTelemetryFrame(snap))}\n\n`;
        for (const c of sseClients.keys()) writeSseFrame(c, telemetryPayload);

        const stateFrame = buildStateFrame(snap);
        const sig = stateSignature(stateFrame);
        if (sig !== lastStateSig || now - lastStateSentAt >= 5000) {
          lastStateSig = sig;
          lastStateSentAt = now;
          const statePayload = `event: state\ndata: ${JSON.stringify(stateFrame)}\n\n`;
          for (const c of sseClients.keys()) writeSseFrame(c, statePayload);
        }
      }
      if (miniappSseClients.size > 0) {
        const miniPayload = `data: ${JSON.stringify({
          ts: snap.ts,
          drones: (snap.drones || []).map((d) => ({
            id: d.id,
            lon: d.lon,
            lat: d.lat,
            alt: d.alt,
            heading: d.heading,
            status: d.status,
            stage: d.stage,
            orderId: d.orderId,
            legTarget: d.legTarget,
            distToPickupM: d.distToPickupM,
            legDistM: d.legDistM,
            legEtaSec: d.legEtaSec,
            distToDestM: d.distToDestM,
            etaSec: d.etaSec,
            speedMps: d.speedMps,
          })),
        })}\n\n`;
        for (const c of miniappSseClients.keys()) writeSseFrame(c, miniPayload);
      }
    }, 60);
  }

  function stop() {
    stopping = true;
    clearInterval(broadcastTimer);
    clearInterval(sessionTimer);
    for (const clients of [sseClients, miniappSseClients]) {
      for (const res of clients.keys()) closeStream(clients, res);
    }
  }

  return {
    getStreamStats: () => ({ clientCount: sseClients.size, lastFrameAt: lastSseFrameAt }),
    handleAdminStream,
    handleMiniappStream,
    startSseBroadcast,
    stop,
  };
}

module.exports = {
  createStreamHandlers,
  buildTelemetryFrame,
  buildStateFrame,
  STATIC_DRONE_KEYS,
};
