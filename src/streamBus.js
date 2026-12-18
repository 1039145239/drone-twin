(function () {
  if (window.DroneStreamBus) return;

  function apiOriginUrl(path) {
    return path;
  }

  const listeners = new Set();
  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('drone-twin-snap-v1') : null;
  let started = false;
  let lastMsgAt = 0;
  let isLeader = false;
  let fallbackPending = false;
  let leaderEs = null;
  let fallbackTimer = null;
  let activeStreamPath = '/api/stream';
  let activeSnapPath = '/api/snapshot';

  // 高/低频分离缓存：将 telemetry 高频帧与 state 低频帧合成完整标准 snapshot
  let latestTelemetry = null;
  let latestState = null;
  const droneMetaById = new Map();

  function synthesizeSnapshot() {
    if (!latestTelemetry && !latestState) return null;
    const baseState = latestState || {};
    const baseTel = latestTelemetry || {};
    const mergedDrones = (baseTel.drones || []).map((d) => {
      const meta = droneMetaById.get(d.id);
      return meta ? { ...meta, ...d } : d;
    });
    return {
      ...baseState,
      ...baseTel,
      drones: mergedDrones,
    };
  }

  function emit(snap) {
    if (!snap || typeof snap !== 'object') return;
    lastMsgAt = Date.now();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch (e) {
        console.warn('streamBus listener fail', e);
      }
    }
  }

  function applyFullSnapshot(snap, broadcast = false) {
    if (!snap || typeof snap !== 'object') return;
    latestTelemetry = {
      ts: snap.ts,
      timeScale: snap.timeScale,
      cruiseMps: snap.cruiseMps,
      count: snap.count,
      moving: snap.moving,
      dispatched: snap.dispatched,
      completed: snap.completed,
      conflicts: snap.conflicts,
      matchMetrics: snap.matchMetrics,
      drones: snap.drones || [],
    };
    latestState = {
      importedDroneIds: snap.importedDroneIds,
      autoConfirmOrders: snap.autoConfirmOrders,
      defaultDispatchMode: snap.defaultDispatchMode,
      fleetPolicy: snap.fleetPolicy,
      orderPoolOpen: snap.orderPoolOpen,
      mergeProximityM: snap.mergeProximityM,
      mergeMinBatteryPct: snap.mergeMinBatteryPct,
      mergeMaxOrders: snap.mergeMaxOrders,
      mergeGroups: snap.mergeGroups,
      mergeSuggestions: snap.mergeSuggestions || [],
      orders: snap.orders || [],
      awaitingBOrders: snap.awaitingBOrders || [],
      orderStats: snap.orderStats,
      weatherMeltdown: snap.weatherMeltdown,
      noflyZones: snap.noflyZones || [],
      alerts: snap.alerts || [],
      faultIncidents: snap.faultIncidents || [],
      bConflictNotices: snap.bConflictNotices || [],
    };
    droneMetaById.clear();
    for (const d of snap.drones || []) {
      droneMetaById.set(d.id, d);
    }
    emit(snap);
    if (broadcast && activeStreamPath === '/api/stream') bc?.postMessage(snap);
  }

  function applyTelemetryFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    const { type: _t, ...rest } = frame;
    latestTelemetry = rest;
    const snap = synthesizeSnapshot();
    if (snap) {
      emit(snap);
      if (activeStreamPath === '/api/stream') bc?.postMessage(snap);
    }
  }

  function applyStateFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    const { type: _t, ts: _ts, droneMeta, ...rest } = frame;
    latestState = rest;
    if (Array.isArray(droneMeta)) {
      for (const m of droneMeta) {
        if (m?.id) droneMetaById.set(m.id, m);
      }
    }
    const snap = synthesizeSnapshot();
    if (snap) {
      emit(snap);
      if (activeStreamPath === '/api/stream') bc?.postMessage(snap);
    }
  }

  if (bc) {
    bc.onmessage = (ev) => applyFullSnapshot(ev.data, false);
  }

  function openLeaderEventSource() {
    isLeader = true;
    const url = apiOriginUrl(activeStreamPath);
    try { leaderEs?.close(); } catch {}
    leaderEs = new EventSource(url, { withCredentials: true });
    leaderEs.onmessage = (ev) => {
      try {
        applyFullSnapshot(JSON.parse(ev.data), true);
      } catch (e) {
        console.warn('snapshot parse fail', e);
      }
    };
    leaderEs.addEventListener('telemetry', (ev) => {
      try {
        applyTelemetryFrame(JSON.parse(ev.data));
      } catch (e) {
        console.warn('telemetry parse fail', e);
      }
    });
    leaderEs.addEventListener('state', (ev) => {
      try {
        applyStateFrame(JSON.parse(ev.data));
      } catch (e) {
        console.warn('state parse fail', e);
      }
    });
    leaderEs.onerror = () => {
      // EventSource auto-reconnects unless closed
    };
    window.addEventListener('beforeunload', () => {
      try { leaderEs?.close(); } catch {}
    }, { once: true });
  }

  function start(opts = {}) {
    if (opts.streamPath) activeStreamPath = opts.streamPath;
    if (opts.snapshotPath) activeSnapPath = opts.snapshotPath;
    if (started) return;
    started = true;

    if (bc && navigator.locks?.request && activeStreamPath === '/api/stream') {
      navigator.locks.request('drone-twin-sse-leader-v1', () => new Promise(() => {
        if (!started) return;
        openLeaderEventSource();
      }));

      fallbackTimer = setInterval(() => {
        if (!started || isLeader || fallbackPending || document.visibilityState !== 'visible') return;
        if (Date.now() - lastMsgAt < 2500) return;
        fallbackPending = true;
        fetch(apiOriginUrl(activeSnapPath), { cache: 'no-store', credentials: 'include' })
          .then((r) => (r.ok ? r.json() : null))
          .then((snap) => { if (snap) applyFullSnapshot(snap, false); })
          .catch(() => {})
          .finally(() => { fallbackPending = false; });
      }, 2000);
    } else {
      openLeaderEventSource();
    }
  }

  function disconnect() {
    started = false;
    isLeader = false;
    latestTelemetry = null;
    latestState = null;
    droneMetaById.clear();
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    try { leaderEs?.close(); } catch {}
    leaderEs = null;
  }

  window.DroneStreamBus = {
    subscribe(fn, opts = {}) {
      listeners.add(fn);
      start(opts);
      return () => listeners.delete(fn);
    },
    disconnect,
    apiOriginUrl,
  };
})();
