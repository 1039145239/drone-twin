export const weekdays = '一二三四五六日';
export const minutesPerDay = 24 * 60;

export function clockMinutes(raw) {
  const match = /^(\d{1,2}):([0-5]\d)$/.exec(raw);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

function readDays(label) {
  if (!label || /^(每天|每日|全周|周一至周日)$/.test(label)) return [0, 1, 2, 3, 4, 5, 6];
  if (label === '工作日') return [0, 1, 2, 3, 4];
  if (label === '周末') return [5, 6];
  const result = new Set();
  for (const spec of label.split(/[,，、]/)) {
    const match = /^周([一二三四五六日天])(?:(?:至|-)(?:周)?([一二三四五六日天]))?$/.exec(spec);
    if (!match) return null;
    const first = weekdays.indexOf(match[1].replace('天', '日'));
    const last = weekdays.indexOf((match[2] ?? match[1]).replace('天', '日'));
    for (let day = first; ; day = (day + 1) % 7) {
      result.add(day);
      if (day === last) break;
    }
  }
  return [...result];
}

export function readWeeklyRoster(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (/^(休息|停飞|不排班)$/.test(value)) return [];
  const slots = [];
  for (const entry of value.replace(/：/g, ':').replace(/星期/g, '周').split(/[;；\n]/)) {
    const match = /^([^\d]*?)(全天|\d{1,2}:\d{2}\s*(?:-|—|–|~|至)\s*\d{1,2}:\d{2})$/.exec(entry.trim());
    if (!match) return null;
    const days = readDays(match[1].replace(/\s/g, ''));
    const [start, end] = match[2] === '全天'
      ? [0, minutesPerDay]
      : match[2].split(/\s*(?:-|—|–|~|至)\s*/).map(clockMinutes);
    if (!days || start == null || start >= minutesPerDay || end == null || start === end) return null;
    slots.push({ days, start, end });
  }
  return slots;
}

export function formatRosterTime(minutes) {
  const hour = String(Math.floor(minutes / 60)).padStart(2, '0');
  const minute = String(minutes % 60).padStart(2, '0');
  return `${hour}:${minute}`;
}

function formatDays(days) {
  const sorted = [...days].sort((a, b) => a - b);
  const key = sorted.join('');
  if (key === '0123456') return '全周';
  if (key === '01234') return '工作日';
  if (key === '56') return '周末';
  const runs = [];
  for (const day of sorted) {
    const last = runs.at(-1);
    if (last && last.end + 1 === day) last.end = day;
    else runs.push({ start: day, end: day });
  }
  return runs.map(({ start, end }) => start === end ? `周${weekdays[start]}` : `周${weekdays[start]}至${weekdays[end]}`).join('、');
}

export function formatWeeklyRoster(slots) {
  if (!slots.length) return '不排班';
  const combined = new Map();
  for (const { days, start, end } of slots) {
    const time = start === 0 && end === minutesPerDay ? '全天' : `${formatRosterTime(start)}-${formatRosterTime(end)}`;
    if (!combined.has(time)) combined.set(time, new Set());
    for (const day of days) combined.get(time).add(day);
  }
  return [...combined].map(([time, days]) => `${formatDays(days)} ${time}`).join('；');
}
