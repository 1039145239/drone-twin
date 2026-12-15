import { evaluateCargoPurpose } from './compliance.mjs';
export const waves = ['产地直发', '分仓调拨', '次日达'];
export const channels = ['直播间', '小程序', '合作社批量', '老客户复购'];
export function receive(seed, cap, ports) {
  const [base, ...sites] = ports;
  if (!base || sites.length < 2) return [];
  const rows = [];
  for (let n = 1; n <= 34; n++) {
    const ref = { 7: 3, 17: 13, 28: 24 }[n];
    const group = n <= 3;
    const dest = sites[(group ? 0 : n) % sites.length];
    const crop = group || n % 3 ? '柑橘' : '蜂蜜';
    const wave = !group && n % 5 === 0 ? 2 : crop === '柑橘' ? 0 : 1;
    const kg = [12, 27].includes(n)
      ? null
      : n === 11
        ? 86 + (seed % 14)
        : group
          ? [0, Math.floor(cap * 0.3), Math.floor(cap * 0.3), cap - 2 * Math.floor(cap * 0.3)][n]
          : Math.min(cap, 20 + ((Math.imul((seed ^ (n * 2654435761)) >>> 0, 1597334677) >>> 0) % 11));
    const row = {
      n,
      id: 'NY' + String(n).padStart(3, '0'),
      channel: channels[(n - 1) % 4],
      kg,
      crop,
      wave,
      phone: '1380000' + String(n).padStart(4, '0'),
      plot: dest.name + ' · ' + (group ? 1 : n) + '号地',
      dest: dest.name,
      from: base.id,
      to: dest.id,
      minute: n * 3,
      extra: { cargoName: crop + '农产品' },
    };
    rows.push(ref ? { ...rows[ref - 1], id: row.id, n, minute: row.minute, channel: row.channel } : row);
  }
  return rows;
}
export function clean(rows) {
  const valid = [],
    logs = [];
  for (const o of rows) {
    const match = valid.find(
      (p) => p.phone === o.phone && p.plot === o.plot && Math.abs(o.minute - p.minute) <= 30,
    );
    if (!o.kg || !evaluateCargoPurpose(o).ok)
      logs.push({ bad: true, text: '第' + o.n + '单 · ' + (!o.kg ? '重量为空' : '用途违规') + '，打回' });
    else if (match)
      logs.push({
        bad: false,
        text:
          '第' + o.n + '单与第' + match.n + '单手机号、地块一致，间隔' + (o.minute - match.minute) + '分钟，并单',
      });
    else valid.push(o);
  }
  return { valid, logs };
}
export function planBatch(config, ports) {
  const { seed, cap, groups, split, hour, day } = config;
  const rows = receive(seed, config.sourceCap || cap, ports);
  const { valid, logs } = clean(rows);
  if (!rows.length) return { rows, orders: [], logs, flights: [] };
  if (!Number.isFinite(cap) || cap <= 0) throw Error('机型载荷无效');
  const orders = valid.map((o) => {
    const due = new Date(day + 'T' + String(hour).padStart(2, '0') + ':00:00+08:00');
    return { ...o, promise_time: new Date(+due + (o.wave === 2 ? 86400000 : 0)).toISOString() };
  });
  const flights = [],
    used = new Set();
  for (const ids of groups) {
    const members = ids.map((id) => orders.find((o) => o.n === id));
    const first = members[0];
    if (
      ids.length < 2 ||
      new Set(ids).size !== ids.length ||
      members.some((o) => !o || used.has(o.n) || o.plot !== first.plot || o.wave !== first.wave)
    )
      throw Error('仅支持同地块、同波次、同时效的未处理订单');
    const kg = members.reduce((s, o) => s + o.kg, 0);
    if (kg > cap) throw Error('合单重量超过机型载荷');
    ids.forEach((id) => used.add(id));
    flights.push({ ...first, kg, ids: members.map((o) => o.id) });
  }
  if (new Set(split).size !== split.length || split.some((n) => !orders.some((o) => o.n === n && o.kg > cap))) {
    throw Error('只能拆分未处理的超重有效订单，每单限拆一次');
  }
  for (const o of orders) {
    if (used.has(o.n)) continue;
    if (o.kg > cap && !split.includes(o.n)) continue;
    for (let left = o.kg; left > 0; left -= cap) flights.push({ ...o, kg: Math.min(cap, left), ids: [o.id] });
  }
  flights.sort((a, b) => a.wave - b.wave || a.n - b.n);
  return {
    rows,
    orders,
    logs,
    flights: flights.map((f, i) => ({ ...f, task: 'W' + seed + '-' + String(i + 1).padStart(2, '0') })),
  };
}
