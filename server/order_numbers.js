const { randomInt } = require('node:crypto');
const { AppError } = require('./lib/errors');

// 订单池由单个调度进程管理。重启时同时恢复已入池和 B 岗尚未交接的占号。
const used = new Set();
const aliasesById = new Map();
function displayId(id) {
  const primary = id?.replace(/^(JT\d{11})-\d+$/, '$1');
  return aliasesById.get(id) || aliasesById.get(primary) || primary;
}

// B 岗拆单的各架次有独立主键，展示时仍归属同一张接入单。
function registerOrigin(id, extra) {
  if (extra?.source !== 'ops_demo' || !Array.isArray(extra.originIds) || extra.originIds.length !== 1) return;
  const [origin] = extra.originIds;
  if (origin !== id && /^JT\d{11}$/.test(origin)) {
    aliasesById.set(id, origin);
    used.add(origin);
  }
}

// 既有 W/O 单按下单日生成展示号，保留原主键、收款记录和任务关联。
function registerLegacy(key, day) {
  if (aliasesById.has(key)) return aliasesById.get(key);
  const prefix = 'JT' + day.slice(5).replace('-', '') + '5113';
  const start = [...key].reduce((v, c) => (v * 31 + c.charCodeAt(0)) % 1000, 0);
  for (let i = 0; i < 1000; i++) {
    const id = prefix + String((start+i)%1000).padStart(3,'0');
    if (!used.has(id)) {
      used.add(id);
      aliasesById.set(key, id);
      return id;
    }
  }
  return key;
}
function origins(extra) {
  return (Array.isArray(extra?.originIds) ? extra.originIds : []).map(id => aliasesById.get(extra.batch + '/' + id) || id);
}
async function restoreNumbers(query) {
  const orders = await query("SELECT id, created_at, extra FROM delivery_order ORDER BY created_at, id");
  const receipts = await query("SELECT meta FROM audit_log WHERE action_type='ops_receive'");
  for (const { id } of orders) if (id.startsWith('JT')) used.add(id.split('-')[0]);
  for (const { meta } of receipts) {
    const receipt = typeof meta === 'string' ? JSON.parse(meta) : meta;
    for (const id of receipt.numbers) used.add(id);
  }
  for (const { id, created_at, extra } of orders) {
    const meta = typeof extra === 'string' ? JSON.parse(extra) : extra;
    if (id.startsWith('JT')) {
      registerOrigin(id, meta);
      continue;
    }
    const day = new Date(+new Date(created_at) + 28800000).toISOString().slice(0,10);
    const source = meta?.batch && Array.isArray(meta.originIds) ? meta.originIds : [];
    if (source.length) {
      const aliases = source.map(n => registerLegacy(meta.batch + '/' + n, day));
      aliasesById.set(id, aliases[0]);
    } else aliasesById.set(id, registerLegacy(id.replace(/-\d+$/, ''), day));
  }
}

function issueNumbers(count = 1, day = new Date(Date.now() + 28800000).toISOString().slice(0, 10)) {
  const prefix = 'JT' + day.slice(5).replace('-', '') + '5113';
  const free = [];
  for (let n = 0; n < 1000; n++) {
    const id = prefix + String(n).padStart(3, '0');
    if (!used.has(id)) free.push(id);
  }
  if (free.length < count) throw new AppError('当日 JT 订单号已用完，请检查接单日期', 409);
  return Array.from({ length: count }, () => {
    const [id] = free.splice(randomInt(free.length), 1);
    used.add(id);
    return id;
  });
}

module.exports = { restoreNumbers, registerOrigin, issueNumbers, displayId, origins };
