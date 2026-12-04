(function () {
  if (window.DroneStreamBus) return;

  function apiOriginUrl(path) {
    const isLocal5180 =
      location.port === '5180' &&
      (location.hostname === '127.0.0.1' || location.hostname === 'localhost');
    return isLocal5180 ? `${location.protocol}//${location.hostname}:5181${path}` : path;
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

  if (bc) {
    bc.onmessage = (ev) => emit(ev.data);
  }

  function openLeaderEventSource() {
    isLeader = true;
    const url = apiOriginUrl(activeStreamPath);
    try { leaderEs?.close(); } catch {}
    leaderEs = new EventSource(url, { withCredentials: true });
    leaderEs.onmessage = (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        emit(snap);
        if (activeStreamPath === '/api/stream') bc?.postMessage(snap);
      } catch (e) {
        console.warn('snapshot parse fail', e);
      }
    };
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
          .then((snap) => { if (snap) emit(snap); })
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
