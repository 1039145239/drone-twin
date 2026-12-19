// 以北京时间的日期为种子。各端看到相同的模拟历史，每小时严格等于两段半小时之和。
export function dailyHistory(now = Date.now()) {
  const today = Math.floor((now + 8 * 3600000) / 86400000);
  return Array.from({ length: 60 }, (_, i) => {
    const day = today - 60 + i;
    const date = new Date(day * 86400000).toISOString().slice(0, 10);
    let state = Math.imul(day, 2654435761) >>> 0;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const halves = [];
    for (let h = 0; h < 24; ++h) {
      const boost = h >= 9 && h <= 17 ? 4 : 0;
      const sample = () => 5 + boost + Math.floor(random() * (21 - boost));
      const first = sample();
      halves.push(first, Math.max(20 - first, sample()));
    }
    return { date, halves, hours: Array.from({ length: 24 }, (_, h) => halves[h * 2] + halves[h * 2 + 1]) };
  });
}

export function forecastRate(history, recent, now = Date.now()) {
  const slot = Math.floor((now + 8 * 3600000) / 1800000) % 48;
  // 同时段近七天、近六十天各占一半，批次增量对第二个半小时的影响逐渐减弱。
  const baseline = offset => {
    const index = (slot + offset + 48) % 48;
    const mean = rows => rows.reduce((sum, d) => sum + d.halves[index], 0) / rows.length;
    return (mean(history.slice(-7)) + mean(history)) / 2;
  };
  const base = baseline(-1);
  const delta = recent == null ? 0 : recent - base;
  const next = Math.round(Math.max(0, baseline(0) + delta * 0.6));
  const following = Math.round(Math.max(0, baseline(1) + delta * 0.35));
  const normal = [next, next + following];
  return { base: Math.round(base), normal, peak: normal.map(v => Math.round(v * 1.4)) };
}
