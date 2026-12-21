import { logicalRouteKm } from './pricing.mjs';
import { evaluateCargoPurpose } from './compliance.mjs';
export const waves = ['产地直发', '分仓调拨', '次日达'];
export const channels = ['直播间', '小程序', '合作社批量', '老客户复购'];
// 只兼容旧版 B 岗固定演示单，保持原有订单号、载荷和时间承诺。
export const patrolTask = { cargoName: '植保巡田', serviceType: 'patrol', acreage: 16 };
export function upgradePatrolPromise(row) {
  if (row.id !== 'NY022' || row.kg !== 15 || row.extra?.serviceType !== 'lift' ||
      row.extra.cargoName !== '农产品吊运' || !row.extra.priorityBatch) return row;
  return { ...row, crop: patrolTask.cargoName, plot: row.dest + ' · ' + patrolTask.cargoName,
    extra: { ...row.extra, ...patrolTask } };
}

const citrusIds = [14, 15, 16, 18, 19, 20];

export function canConsolidate(order) {
  return !order.extra.priorityBatch || citrusIds.includes(order.n);
}

export function receive(seed, cap, ports, numbers = []) {
  const [base, ...sites] = ports;
  if (!base || sites.length < 2) return [];
  // 保留原来的 3 组重复、2 单异常、超重拆单及 NY001–003 合单演练。
  const town = ports.find(p => p.id === 'P04') || base;
  const village = (id, name, fallback) =>
    ports.find(p => p.id === id || p.name?.includes(name)) || sites[fallback];
  const liu = village('P08', '刘家庙', 1);
  const wu = village('P05', '五谷台', 0);
  const destinations = ports.filter(p => p !== town && p !== liu && p !== wu &&
    (p.lat == null || town.lat == null || logicalRouteKm(town, p) <= 7.8));
  const medicine = destinations[seed % destinations.length] || wu;
  const rows = [];
  let otherChannel = 0;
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
      id: numbers[n - 1] || 'NY' + String(n).padStart(3, '0'),
      channel: '',
      kg,
      crop,
      wave,
      phone: '1380000' + String(n).padStart(4, '0'),
      plot: dest.name + ' · ' + (group ? 1 : n) + '号地',
      dest: dest.name,
      from: base.id,
      to: dest.id,
      minute: n <= 7 ? (n - 1) * 3 : 18 + Math.floor((n - 7) * 11 / 27),
      extra: { cargoName: crop + '农产品' },
    };
    const citrus = citrusIds.includes(n);
    if (citrus || [21, 22, 23].includes(n)) {
      const drug = n === 23;
      const parcel = drug || n === 21;
      const target = drug ? medicine : citrus ? liu : wu;
      const cargoName = drug ? '急需药品' : parcel ? '普通包裹' : citrus ? '柑橘农产品' : patrolTask.cargoName;
      Object.assign(row, {
        from: town.id, to: target.id, dest: target.name, plot: target.name + ' · ' + cargoName,
        wave: 0, kg: drug ? 1 + (seed % 10) : citrus ? 5 : parcel ? 6 : 15,
        crop: citrus ? '柑橘' : cargoName,
        // 16 亩按巡田费率结算为 100 元，保留原固定单的报价和 15 kg 载荷。
        extra: n === 22 ? { ...patrolTask, priorityBatch: true }
          : { cargoName, serviceType: parcel ? 'downlink' : 'lift', priorityBatch: true },
      });
    }
    if (n === 25 || n === 26) {
      const blocked = n === 25;
      const target = blocked ? liu : wu;
      const cargoName = blocked ? '商业建筑砂石' : '植保巡田';
      Object.assign(row, {
        from: town.id, to: target.id, dest: target.name,
        plot: target.name + ' · ' + (blocked ? '合作社顺带交来的建材单' : '植保巡田 · 半径 10 km'),
        wave: 0, kg: blocked ? 30 : 15, crop: cargoName,
        extra: blocked
          ? { priorityBatch: true, cargoName, serviceType: 'lift', purposeBlocked: true, farmerName: '合作社顺带交来的建材单' }
          : { priorityBatch: true, cargoName, serviceType: 'patrol', acreage: 18, operationRadiusKm: 10 },
      });
    }
    row.channel = row.extra.priorityBatch ? '小程序' : channels[[0, 2, 3][otherChannel++ % 3]];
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
    // 违规演示件仅保留为待拦截的审核记录，禁止用于合单或派飞。
    const inspectionOnly = o.n === 25 && o.extra?.purposeBlocked === true && o.extra.cargoName === '商业建筑砂石';
    if (!o.kg || (!inspectionOnly && !evaluateCargoPurpose(o).ok))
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
  const rows = receive(seed, config.sourceCap || cap, ports, config.numbers);
  const { valid, logs } = clean(rows);
  if (!rows.length) return { rows, orders: [], logs, flights: [] };
  // 与 delivery_order.weight_kg 的两位小数精度一致，避免浮点余数生成 0 kg 架次。
  const capacityUnits = Math.round(cap * 100);
  if (!Number.isFinite(cap) || capacityUnits <= 0) throw Error('机型载荷无效');
  const orders = valid.map((o) => {
    const due = new Date(day + 'T' + (hour === 24 ? '23:59:59' : String(hour).padStart(2, '0') + ':00:00') + '+08:00');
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
      members.some((o) => !o || !canConsolidate(o) || used.has(o.n) ||
        o.plot !== first.plot || o.wave !== first.wave || o.from !== first.from || o.to !== first.to)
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
    for (let left = Math.round(o.kg * 100); left > 0; left -= capacityUnits) {
      flights.push({ ...o, kg: Math.min(capacityUnits, left) / 100, ids: [o.id] });
    }
  }
  const rank = f => f.extra.cargoName === '急需药品' ? 0 : f.extra.priorityBatch ? 1 : 2;
  flights.sort((a, b) => rank(a) - rank(b) || a.wave - b.wave || a.n - b.n);
  return {
    rows,
    orders,
    logs,
    flights: flights.map((f, i) => ({ ...f, task: 'W' + seed + '-' + String(i + 1).padStart(2, '0') })),
  };
}
