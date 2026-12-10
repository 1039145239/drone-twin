const { clockMinutes, minutesPerDay: DAY, readWeeklyRoster } = require('../src/weeklyRoster.mjs');

const MINUTE = 60000;
const WEEK = 7 * DAY;
const localTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const serviceNames = {
  lift: '吊运',
  spray: '打药',
  spread: '撒肥',
  patrol: '巡田',
  downlink: '顺路包裹',
};
const serviceAliases = {
  植保巡田: 'patrol',
  巡检: 'patrol',
  普通包裹: 'downlink',
  顺路下行: 'downlink',
  顺路下行包裹: 'downlink',
};

function partsAt(time) {
  const parts = {};
  for (const { type, value } of localTime.formatToParts(time)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  return parts;
}

function normalizeBooking(raw, reference = Date.now()) {
  const schedule = String(raw ?? '').trim().replace(/：/g, ':').replace(/(?:—|–|～|~|至)/g, '-');
  if (!schedule || schedule === '立即出发') return { schedule: '立即出发' };
  const match = /^(今天|今日|明天|明早|明日|\d{4}-\d{2}-\d{2})[ T]?(\d{1,2}:\d{2})(?:\s*-\s*(\d{1,2}:\d{2}))?$/.exec(schedule);
  const start = match ? clockMinutes(match[2]) : null;
  const end = match?.[3] ? clockMinutes(match[3]) : null;
  if (!match || start == null || start >= DAY || (match[3] && (end == null || end === start))) {
    throw new Error('预约时间格式无效，请使用「立即出发」「今天 15:00」或「2026-12-04 15:00-17:00」');
  }

  const date = /^\d/.test(match[1]) ? match[1].split('-').map(Number) : null;
  const { year, month, day } = partsAt(reference);
  const [y, m, d] = date ?? [year, month, day];
  const midnight = Date.UTC(y, m - 1, d);
  const checked = new Date(midnight);
  if (!Number.isFinite(midnight) || checked.getUTCFullYear() !== y || checked.getUTCMonth() !== m - 1 || checked.getUTCDate() !== d) {
    throw new Error('预约日期无效');
  }
  const localMidnight = midnight + (match[1].startsWith('明') ? DAY * MINUTE : 0) - 8 * 60 * MINUTE;
  const scheduledAt = localMidnight + start * MINUTE;
  const scheduledUntil = end == null ? null : localMidnight + (end < start ? end + DAY : end) * MINUTE;
  return {
    schedule,
    scheduledAt: new Date(scheduledAt).toISOString(),
    ...(scheduledUntil == null ? {} : { scheduledUntil: new Date(scheduledUntil).toISOString() }),
  };
}

function checkBooking(order, now, durationMs) {
  try {
    const extra = order.extra || {};
    const reference = new Date(extra.bookingReference ?? order.created_at ?? now).getTime();
    const booking = extra.scheduledAt ? extra : normalizeBooking(extra.schedule, reference);
    if (!booking.scheduledAt) return null;
    const start = Date.parse(booking.scheduledAt);
    const end = booking.scheduledUntil == null ? null : Date.parse(booking.scheduledUntil);
    if (!Number.isFinite(start) || (end != null && (!Number.isFinite(end) || end <= start))) return '预约时段无效';
    if (now < start) return '未到预约开始时间';
    if (end != null && now + durationMs > end) return '预约时段不足以完成本架次';
    return null;
  } catch {
    return '预约时段无效';
  }
}

function parseRoster(raw) {
  const slots = readWeeklyRoster(raw);
  return slots && slots.flatMap(({ days, start, end }) =>
    days.map((day) => [day * DAY + start, day * DAY + (end < start ? end + DAY : end)])
  );
}

function checkRoster(raw, now, durationMs) {
  const windows = parseRoster(raw);
  if (!windows) return '设备排班格式无效';
  const { year, month, day, hour, minute, second } = partsAt(now);
  const weekday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
  const start = weekday * DAY + hour * 60 + minute + second / 60;
  const end = start + durationMs / MINUTE;
  const intervals = windows.flatMap(([from, to]) => [[from - WEEK, to - WEEK], [from, to], [from + WEEK, to + WEEK]]);
  let coveredUntil = start;
  for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
    if (from > coveredUntil) break;
    coveredUntil = Math.max(to, coveredUntil);
    if (coveredUntil >= end) return null;
  }
  return windows.length ? `设备排班不覆盖本架次作业时段（${raw}）` : '设备当前无可作业排班';
}

function airspacePorts(raw, ports) {
  const value = String(raw ?? '').trim();
  if (value === '全区适飞走廊') return 'all';
  if (/^(禁飞|停飞)$/.test(value)) return new Set();
  const tokens = value.replace(/^(?:仅限|限用|站点|起降点)\s*[:：]?\s*/, '').split(/[,，、\s]+/).filter(Boolean);
  if (!tokens.length) return null;
  const allowed = new Set();
  for (const token of tokens) {
    const id = token.toUpperCase();
    const port = ports.get(id) ?? [...ports.values()].find((p) => p.name === token);
    if (!port) return null;
    allowed.add(port.id);
  }
  return allowed;
}

function serviceTypes(raw) {
  const types = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，、\s]+/);
  const normalized = types.filter(Boolean).map((rawType) => {
    const type = String(rawType).trim().toLowerCase();
    if (Object.hasOwn(serviceNames, type)) return type;
    if (Object.hasOwn(serviceAliases, type)) return serviceAliases[type];
    return Object.keys(serviceNames).find((key) => serviceNames[key] === type);
  });
  return normalized.length && normalized.every(Boolean) ? [...new Set(normalized)] : null;
}

function checkProfilePermission(profile, ports, route, serviceType) {
  const allowed = airspacePorts(profile?.airspaceZone, ports);
  const unsupported = allowed === 'all' ? null : route.find((port) => !allowed?.has(port));
  const airspaceError = allowed === null ? '设备空域权限配置无效'
    : unsupported ? `空域权限不包含 ${unsupported}` : null;
  const supported = serviceTypes(profile?.serviceTypes);
  const canDoDownlink = serviceType === 'downlink' && Boolean(supported?.length);
  const canDoPatrol = serviceType === 'patrol' && Boolean(supported?.some((s) => ['patrol', 'spray', 'spread'].includes(s)));
  const serviceError = (supported?.includes(serviceType) || canDoDownlink || canDoPatrol)
    ? null
    : `设备不支持${serviceNames[serviceType] || serviceType}服务`;
  return [airspaceError, serviceError].filter(Boolean);
}

module.exports = { normalizeBooking, checkBooking, parseRoster, checkRoster, airspacePorts, serviceTypes, checkProfilePermission };
