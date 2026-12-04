const REFRESH_MS = 2500;

/** @param {(data: import('../../types/twin').AnalyticsPayload) => void} update */
export function createAAnalyticsRefresh(update) {
  /** @type {AbortController | undefined} */
  let current;

  function cancel() {
    current?.abort();
    current = undefined;
  }

  async function refresh() {
    cancel();
    const request = new AbortController();
    current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
    try {
      const response = await fetch('/api/a/analytics', { cache: 'no-store', signal });
      if (!response.ok) return false;
      const data = await response.json();
      if (signal.aborted) return false;
      update(data);
      return true;
    } catch {
      // Keep the previous report and retry on the next refresh.
      return false;
    } finally {
      if (current === request) current = undefined;
    }
  }

  function refreshVisible() {
    if (!current && document.visibilityState === 'visible') void refresh();
  }

  function watch() {
    const timer = window.setInterval(refreshVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }

  return { refresh, refreshVisible, watch, cancel };
}
