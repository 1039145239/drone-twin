const { corsHeaders, json } = require('../middleware/http_utils');

function createStreamHandlers({ sim, query, requireAdminAuth, resolveAuthUser }) {
  const sseClients = new Set();
  const miniappSseClients = new Set();
  let lastSseFrameAt = 0;

  function writeSseFrame(res, frame) {
    if (res.destroyed || res.writableNeedDrain) return;
    res.write(frame, (error) => {
      if (!error) lastSseFrameAt = Date.now();
    });
  }

  async function handleAdminStream(req, res) {
    try {
      await requireAdminAuth(query, req, []);
    } catch (e) {
      return json(res, e.statusCode ?? 401, { error: e.message, code: e.code });
    }
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    writeSseFrame(res, `data: ${JSON.stringify(sim.snapshot())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  }

  async function handleMiniappStream(url, req, res) {
    const tok = url.searchParams.get('token') || '';
    const fakeReq = tok ? { headers: { authorization: `Bearer ${tok}` } } : req;
    const authUser = await resolveAuthUser(query, fakeReq).catch(() => null);
    if (!authUser) return json(res, 401, { error: '请先登录小程序账号', code: 'UNAUTHORIZED' });
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    writeSseFrame(res, `data: ${JSON.stringify({ ts: Date.now(), drones: sim.snapshot().drones })}\n\n`);
    miniappSseClients.add(res);
    req.on('close', () => miniappSseClients.delete(res));
  }

  function startSseBroadcast() {
    return setInterval(() => {
      if (sseClients.size === 0 && miniappSseClients.size === 0) return;
      const snap = sim.snapshot();
      if (sseClients.size > 0) {
        const payload = `data: ${JSON.stringify(snap)}\n\n`;
        for (const c of sseClients) writeSseFrame(c, payload);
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
        for (const c of miniappSseClients) writeSseFrame(c, miniPayload);
      }
    }, 60);
  }

  return {
    getStreamStats: () => ({ clientCount: sseClients.size, lastFrameAt: lastSseFrameAt }),
    handleAdminStream,
    handleMiniappStream,
    startSseBroadcast,
  };
}

module.exports = { createStreamHandlers };
