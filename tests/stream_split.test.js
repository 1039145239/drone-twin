const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { pool } = require('../server/db');
const sim = require('../server/sim');
const { buildTelemetryFrame, buildStateFrame, STATIC_DRONE_KEYS } = require('../server/routes/stream');

const API_BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5180';

async function readSseEvents(reader, maxEvents, timeoutMs = 4000) {
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  const deadline = Date.now() + timeoutMs;

  while (events.length < maxEvents && Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const readPromise = reader.read();
    const res = await Promise.race([
      readPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE read timeout')), remaining)),
    ]);
    if (res.done) break;
    buf += decoder.decode(res.value, { stream: true });

    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const rawBlock = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;
      let eventName = 'message';
      const dataLines = [];
      for (const line of rawBlock.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) {
        events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
        if (events.length >= maxEvents) break;
      }
    }
  }
  return events;
}

describe('SSE High/Low Frequency Separation', () => {
  const adminCookies = [];

  after(async () => {
    for (const cookie of adminCookies) {
      await fetch(`${API_BASE}/api/admin/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => {});
    }
    await pool.end();
  });

  it('splits snapshot losslessly into smaller telemetry and state frames', () => {
    const full = sim.snapshot();
    const tel = buildTelemetryFrame(full);
    const st = buildStateFrame(full);

    assert.equal(tel.type, 'telemetry');
    assert.equal(st.type, 'state');
    assert.equal(tel.orders, undefined);
    assert.equal(tel.noflyZones, undefined);
    assert.equal(st.drones, undefined);

    const staticSet = new Set(STATIC_DRONE_KEYS);
    for (const d of tel.drones) {
      for (const k of staticSet) assert.equal(Object.hasOwn(d, k), false, `telemetry leaked static key ${k}`);
    }
    assert.equal(tel.drones.length, full.drones.length);
    assert.equal(st.droneMeta.length, full.drones.length);

    // Merged reconstruction preserves every field of every drone
    const metaById = new Map(st.droneMeta.map((m) => [m.id, m]));
    for (const fullD of full.drones) {
      const telD = tel.drones.find((x) => x.id === fullD.id);
      const merged = { ...metaById.get(fullD.id), ...telD };
      assert.deepEqual(merged, fullD);
    }

    assert.ok(
      JSON.stringify(tel).length < JSON.stringify(full).length,
      'telemetry frame should be strictly smaller than full snapshot'
    );
  });

  it('preserves fault and conflict notices across full snapshots and incremental SSE frames', () => {
    let source;
    class TestEventSource extends EventTarget {
      constructor() {
        super();
        source = this;
      }
      close() {}
    }
    const window = { addEventListener() {} };
    runInNewContext(readFileSync(require.resolve('../src/streamBus'), 'utf8'), { window, EventSource: TestEventSource });
    let latest;
    window.DroneStreamBus.subscribe((snapshot) => { latest = snapshot; });
    const full = {
      ...sim.snapshot(),
      importedDroneIds: ['D01'],
      faultIncidents: [{ id: 'FLT-test', step: 'c_frozen' }],
      bConflictNotices: [{ key: 'D01|D02' }],
    };
    const deliver = (type, data) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));

    try {
      source.onmessage(new MessageEvent('message', { data: JSON.stringify(full) }));
      deliver('telemetry', buildTelemetryFrame(full));
      assert.equal(latest.importedDroneIds?.[0], 'D01');
      assert.equal(latest.faultIncidents?.[0]?.id, 'FLT-test');
      assert.equal(latest.bConflictNotices?.[0]?.key, 'D01|D02');

      deliver('state', buildStateFrame({ ...full, importedDroneIds: [], faultIncidents: [{ id: 'FLT-test', step: 'b_landed' }], bConflictNotices: [] }));
      deliver('telemetry', buildTelemetryFrame(full));
      assert.equal(latest.faultIncidents?.[0]?.step, 'b_landed');
      assert.equal(latest.importedDroneIds?.length, 0);
      assert.equal(latest.bConflictNotices?.length, 0);
    } finally {
      window.DroneStreamBus.disconnect();
    }
  });

  it('emits initial full snapshot followed by high-frequency telemetry events and state events on mutation', async () => {
    const loginRes = await fetch(`${API_BASE}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').match(/dt_admin_sid=[^;]+/)?.[0];
    assert.ok(cookie);
    adminCookies.push(cookie);

    const ac = new AbortController();
    const sseRes = await fetch(`${API_BASE}/api/stream`, {
      headers: { Cookie: cookie },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();

    // First event: initial full snapshot ('message'); followed by named 'telemetry' frame
    const initialEvents = await readSseEvents(reader, 2, 4000);
    assert.equal(initialEvents[0].event, 'message');
    assert.ok(Array.isArray(initialEvents[0].data.drones));
    assert.ok(Array.isArray(initialEvents[0].data.noflyZones));
    assert.equal(initialEvents[1].event, 'telemetry');
    assert.equal(initialEvents[1].data.type, 'telemetry');

    // Mutate state via NFZ add/remove to trigger immediate low-frequency 'state' event
    const addRes = await fetch(`${API_BASE}/api/zones/add`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SSE Split Zone', lon: 106.01, lat: 31.472, radiusM: 55 }),
    });
    const added = await addRes.json();
    assert.equal(addRes.status, 200);

    try {
      const more = await readSseEvents(reader, 25, 4000);
      const stateEv = more.find((e) => e.event === 'state' && e.data.noflyZones?.some((z) => z.id === added.zone.id));
      assert.ok(stateEv, 'expected low-frequency state event carrying newly added NFZ');
    } finally {
      await fetch(`${API_BASE}/api/zones/remove`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: added.zone.id }),
      });
      ac.abort();
    }
  });
});
