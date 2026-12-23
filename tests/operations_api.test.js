const { test } = require('node:test');
const assert = require('node:assert/strict');

// 会写入一批演示订单，仅在显式指定的隔离服务中运行。
const run = process.env.RUN_OPS_TRANSFER_TESTS === 'true';
test('operations enforce promises, preserve alerts and deduplicate retries', { skip: !run }, async (t) => {
  const base = new URL(process.env.API_BASE_URL);
  assert.equal(base.hostname, '127.0.0.1');
  assert.notEqual(base.port, '5180');
  const login = await fetch(new URL('/api/admin/auth/login', base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'role_b', password: 'demo123' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie } }));
  const c = await fetch(new URL('/api/admin/auth/login', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'role_c', password: 'demo123' }),
  });
  const cCookie = c.headers.get('set-cookie').split(';')[0];
  t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie: cCookie } }));
  const opened = await fetch(new URL('/api/orders/open-pool', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cCookie },
    body: JSON.stringify({ command: 'pool open' }),
  });
  assert.equal(opened.status, 200);
  const cfg = {
    seed: Date.now(),
    day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
    hour: 24,
    threshold: 10,
    cap: 50,
    sourceCap: 50,
    split: [11],
    groups: [[1, 2, 3]],
  };
  const operations = new URL('/api/operations', base);
  async function post(action, patch = {}, status = 200) {
    const res = await fetch(operations, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ action, config: { ...cfg, ...patch } }),
    });
    const data = await res.json();
    assert.equal(res.status, status, action + ' ' + JSON.stringify(data));
    return data;
  }
  await post('prepare', { split: [11, 11] }, 400);
  await post('write', { split: [] }, 400);
  const early = await Promise.all(Array.from({length: 6}, () => post('forecast')));
  assert.ok(early.every(v => v.waiting));
  assert.equal(early.filter(v => !v.duplicate).length, 1);
  assert.equal((await post('forecast')).duplicate, true);
  const loginA = await fetch(new URL('/api/admin/auth/login', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'role_a', password: 'demo123' }),
  });
  assert.equal(loginA.status, 200);
  const aCookie = loginA.headers.get('set-cookie').split(';')[0];
  t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie: aCookie } }));
  const readRate = async () => (await fetch(new URL('/api/a/order-rate', base), { headers: { cookie: aCookie } })).json();
  assert.deepEqual(await readRate(), { connection: 'B' + cfg.seed, batch: null });
  await post('prepare');
  assert.equal((await readRate()).batch.count, 29);
  const rateSends = await Promise.all([post('forecast', { split: [] }), post('forecast')]);
  assert.equal(rateSends.filter(s => s.duplicate).length, 2);
  assert.match(rateSends[0].summary, /29 单/);
  await post('forecast', { sourceCap: 30 }, 409);
  await post('transfer', {}, 409);
  await post('late', {}, 409);
  await t.test('writing promises publishes the batch once even on concurrent retries', async () => {
    const writes = await Promise.all([post('write'), post('write'), post('write')]);
    assert.equal(writes.filter(v => v.duplicate).length, 2);
    const response = await fetch(new URL('/api/snapshot', base), { headers: { cookie: cCookie } });
    assert.equal(response.status, 200);
    const received = (await response.json()).orders.filter(o => o.extra?.batch === 'B' + cfg.seed);
    assert.equal(received.length, 28);
    assert.equal(new Set(received.map(o => o.id)).size, received.length);
    assert.ok(received.every(o => o.extra.promise_time));
    assert.equal((await post('transfer')).duplicate, true);
  });
  await post('transfer', { hour: 12 }, 409);
  await post('late', { groups: [] }, 409);
  const replies = await Promise.all([post('late'), post('late'), post('late')]);
  assert.equal(replies.filter((a) => a.duplicate).length, 2);
  assert.ok(replies.every((a) => a.ok));
  assert.equal((await post('write')).duplicate, true);
  await post('write', { hour: 22 }, 409);
  await post('prepare', { seed: cfg.seed + 1 });
  const latest = await (await fetch(operations, { headers: { cookie } })).json();
  assert.equal(latest.batch.key, 'B' + cfg.seed);
  assert.equal(latest.batch.orders.length, 29);
  assert.equal(new Set(latest.batch.flights.map((f) => f.task)).size, 28);
  assert.match(latest.alarm, /JT\d{4}5113\d{3}/);
  assert.ok(latest.batch.orders.every(o => /^JT\d{4}5113\d{3}$/.test(o.id)));

  const get = async (path, auth) => {
    const response = await fetch(new URL('/api/' + path, base), { headers: { cookie: auth } });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  await t.test('C imports one approved drone per command in numeric order, including concurrent imports', async () => {
    const original = (await get('snapshot', cCookie)).importedDroneIds;
    const pool = async (payload, auth = cCookie, status = 200) => {
      const res = await fetch(new URL('/api/c/import-pool', base), {
        method: 'POST', headers: { cookie: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      assert.equal(res.status, status);
      return res.json();
    };
    const drones = (await get('snapshot', cCookie)).drones.filter(d => d.reviewStatus === 'approved')
      .map(d => d.id).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    assert.deepEqual(drones.slice(0, 2), ['D01', 'D02']);
    try {
      await pool({ ids: [] });
      await pool({ next: true }, cookie, 403);
      await pool({ next: true, ids: [] }, cCookie, 400);
      const responses = await Promise.all([pool({ next: true }), pool({ next: true })]);
      assert.deepEqual(responses.map(r => r.addedId).sort(), ['D01', 'D02']);
      assert.deepEqual(responses.map(r => r.importedDroneIds.length).sort(), [1, 2]);
      assert.deepEqual((await get('snapshot', cCookie)).importedDroneIds, ['D01', 'D02']);
      for (const id of drones.slice(2)) assert.equal((await pool({ next: true })).addedId, id);
      const full = await pool({ next: true });
      assert.equal(full.addedId, null);
      assert.deepEqual(full.importedDroneIds, drones);
      await pool({ ids: [] });
      assert.equal((await pool({ next: true })).addedId, 'D01');
    } finally {
      await pool({ ids: [] });
      if (original.length) await pool({ ids: original });
    }
  });
  const rate = await get('a/order-rate', aCookie);
  assert.equal(rate.batch.count, 29);
  assert.equal(rate.batch.id, latest.batch.key);
  const snapshot = await get('snapshot', cCookie);
  const arrivals = snapshot.orders.filter(o => o.extra?.batch === latest.batch.key);
  assert.equal(arrivals[0].extra.cargoName, '急需药品');
  assert.equal(arrivals.filter(o => o.extra.priorityBatch).length, 11);
  const pair = snapshot.mergeGroups.find(g => g.ids.length === 2 && g.ids.includes(arrivals[7].id) && g.ids.includes(arrivals[8].id));
  assert.ok(pair, 'expected the two P05 priority tasks to form a flight');
  const { item } = await get('orders/merge-suggestions?pairKey=' + encodeURIComponent(pair.pairKey), cCookie);
  assert.equal(item.primaryOrder.serviceType, 'patrol');
  assert.equal(item.primaryOrder.cargoName, '植保巡田');
  assert.equal(item.mergeType, 'pre_work_piggyback');
  assert.equal(item.metrics.combinedWeightKg, 21);
  assert.equal(item.admission.ok, true);
  const ids = [1, 2, 4, 6].map(i => arrivals[i].id);
  const subset = await get('orders/merge-suggestions?orderIds=' + ids.join(','), cCookie);
  assert.equal(subset.item.metrics.combinedWeightKg, 20);
  assert.deepEqual(new Set([subset.item.primaryOrder, subset.item.secondaryOrder, ...subset.item.additionalOrders].map(o => o.id)), new Set(ids));
  const duplicate = await fetch(new URL('/api/orders/merge-suggestions?orderIds=' + [ids[0], ids[0]].join(','), base), { headers: { cookie: cCookie } });
  assert.equal(duplicate.status, 400);
  const lateSends = await Promise.all([post('forecast', { seed: cfg.seed + 1 }), post('forecast', { seed: cfg.seed + 1 })]);
  assert.equal(lateSends.filter(s => s.duplicate).length, 1);
  assert.equal((await readRate()).batch.id, 'B' + (cfg.seed + 1));
  await t.test('a late cleanup cannot replace the active forecast, and B can select a previous batch', async () => {
    const older = { seed: cfg.seed + 2 }, newer = { seed: cfg.seed + 3 };
    await post('forecast', older);
    await post('forecast', newer);
    await post('prepare', older);
    assert.deepEqual(await readRate(), { connection: 'B' + newer.seed, batch: null });
    await post('forecast', older);
    assert.equal((await readRate()).batch.id, 'B' + older.seed);
  });
  await t.test('opening and preparing a fresh batch concurrently publishes exactly once', async () => {
    const batch = { seed: cfg.seed + 4 };
    const [first, second] = await Promise.all([
      post('prepare', batch), post('prepare', batch), post('forecast', batch), post('forecast', batch),
    ]);
    assert.equal([first, second].filter(v => !v.duplicate).length, 1);
    const active = await readRate();
    assert.equal(active.batch.id, 'B' + batch.seed);
    assert.equal(active.batch.count, 29);
    assert.equal((await post('forecast', batch)).duplicate, true);
  });
  assert.equal(item.metrics.combinedRevenue, 121);
  assert.equal(item.corridor.workloadKm, 2.7);
  assert.equal(item.metrics.combinedCost, 116);
  assert.equal(item.metrics.combinedNetIncome, 5);
  assert.equal(item.checks.cost.ok, true);
  assert.equal(Object.keys(item.checks).length, 5);
  await t.test('B hands off a single 30 kg citrus flight and D receives the six original IDs after C dispatch', async () => {
    const citrus = [14, 15, 16, 18, 19, 20];
    const batch = { seed: cfg.seed + 5, groups: [[1, 2, 3], citrus] };
    const { numbers } = await post('receive', batch);
    const originIds = citrus.map(n => numbers[n - 1]);
    assert.equal(new Set(numbers).size, 34);
    assert.deepEqual((await post('receive', batch)).numbers, numbers);
    const loginMini = await fetch(new URL('/api/miniapp/auth/login', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '18000006521', password: '123456' }),
    });
    assert.equal(loginMini.status, 200);
    const headers = { Authorization: 'Bearer ' + (await loginMini.json()).token };
    t.after(() => fetch(new URL('/api/miniapp/auth/logout', base), { method: 'POST', headers }));
    const synced = async () => {
      const res = await fetch(new URL('/api/miniapp/orders', base), { headers });
      assert.equal(res.status, 200);
      return (await res.json()).orders.filter(o => o.demoBatch);
    };
    const refused = await fetch(new URL('/api/miniapp/order', base), {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({fromPort:'P04',toPort:'P05',serviceType:'lift',weightKg:30,material:'商业建筑砂石',payMode:'wechat'}),
    });
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /用途拦截/);
    const incoming = await synced();
    assert.equal(incoming.length, 11);
    assert.equal(incoming.find(o => o.id === numbers[24]).stageLabel, '用途拦截');
    assert.equal(incoming.find(o => o.id === numbers[25]).operationRadiusKm, 10);
    for (const action of ['transfer', 'late']) {
      const rejected = await post(action, { seed: batch.seed + 1 }, 409);
      assert.match(rejected.error, /请先写入/);
      assert.deepEqual((await synced()).map(o => o.id), incoming.map(o => o.id));
    }
    await post('prepare', { ...batch, groups: [[1, 2, 3]] });
    await post('write', batch);
    const planned = (await synced()).filter(o => originIds.includes(o.id));
    assert.equal(planned.length, 6);
    assert.ok(planned.every(o => o.stageLabel === '拼载中'));
    const c = await get('snapshot', cCookie);
    const splitOrders = c.orders.filter(o => o.extra?.originIds?.includes(numbers[10]));
    const original = (await get('operations', cookie)).batch.orders.find(o => o.id === numbers[10]);
    assert.equal(splitOrders.reduce((sum, o) => sum + Number(o.weight_kg), 0), original.kg);
    assert.ok(splitOrders.every(o => o.weight_kg > 0 && o.weight_kg <= cfg.cap));
    assert.ok(splitOrders.every(o => o.displayId === numbers[10]));
    assert.equal(new Set(splitOrders.map(o => o.extra.systemId)).size, 2);
    const citrusOrders = c.orders.filter(o => o.extra?.batch === 'B' + batch.seed &&
      o.extra.originIds.some(id => originIds.includes(id)));
    assert.equal(citrusOrders.length, 1);
    const [order] = citrusOrders;
    assert.equal(Number(order.weight_kg), 30);
    assert.deepEqual(order.extra.originIds, originIds);
    const dispatch = await fetch(new URL('/api/orders/confirm', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cCookie },
      body: JSON.stringify({ orderId: order.id, action: 'to_b' }),
    });
    assert.equal(dispatch.status, 200, await dispatch.text());
    const loginD = await fetch(new URL('/api/admin/auth/login', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'role_d', password: 'demo123' }),
    });
    assert.equal(loginD.status, 200);
    const dCookie = loginD.headers.get('set-cookie').split(';')[0];
    t.after(() => fetch(new URL('/api/admin/auth/logout', base), { method: 'POST', headers: { cookie: dCookie } }));
    const d = await get('snapshot', dCookie);
    const receipt = d.awaitingBOrders.find(o => o.id === order.id);
    assert.ok(receipt, 'expected a flight ready for D inspection');
    assert.deepEqual(receipt.combinedIds, originIds);
    assert.equal(Number(receipt.combinedKg), 30);
    const linked = (await synced()).filter(o => originIds.includes(o.id));
    assert.equal(linked.length, 6);
    assert.ok(linked.every(o => o.stageLabel === '拼载中' && o.sorties[0].droneId === receipt.droneId));
    const archive = await get('d/export?type=archive&preview=1', cookie);
    assert.deepEqual(archive.headers.slice(0, 2), ['订单号', '系统单号']);
    assert.ok(archive.rows.some(r => r[0] === order.id && r[1] === order.extra.systemId && r[2] === receipt.droneId));
    const archivedSplit = archive.rows.filter(r => r[0] === numbers[10]);
    assert.deepEqual(archivedSplit.map(r => r[1]).sort(), splitOrders.map(o => o.extra.systemId).sort());
    const blocked = await fetch(new URL('/api/orders/confirm', base), {
      method:'POST', headers:{'Content-Type':'application/json',cookie:cCookie},
      body:JSON.stringify({orderId:numbers[24],action:'to_b'}),
    });
    assert.equal(blocked.status,409);
    const gate = await fetch(new URL('/api/orders/merge-suggestions?orderIds=' + [numbers[24],numbers[25]].join(','),base), {headers:{cookie:cCookie}});
    assert.equal(gate.status,409);
    assert.match((await gate.json()).error,/合规闸门/);
    for (const type of ['daily','settlement','archive']) {
      const csv = await fetch(new URL('/api/d/export?type=' + type, base), { headers: { cookie } });
      assert.equal(csv.status, 200);
      const content = await csv.text();
      assert.match(content.split('\n')[0], /订单号.*系统单号/);
      if (type !== 'settlement') assert.ok(content.includes(order.extra.systemId) && content.includes(order.id));
    }
  });
  const pilot = await get('pilot/my-devices?droneId=d02', cookie);
  assert.equal(pilot.devices[0].droneId, 'D02');
  assert.equal(pilot.devices[0].pilotCertNo, undefined);
  assert.equal((await fetch(new URL('/api/a/cost-reviews', base), { headers: { cookie: cCookie } })).status, 403);
});
