// 生成测试数据 SQL（写入 db/seed.sql）
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'seed.sql');

const PORTS = [
  ['VP-LZ-01', '阆中古城',   105.9650, 31.5580],
  ['VP-LZ-02', '七里街道',   106.0100, 31.5800],
  ['VP-LZ-03', '江南街道',   105.9900, 31.5350],
  ['VP-LZ-04', '河溪镇',     106.0500, 31.6100],
  ['VP-LZ-05', '柏垭镇',     105.8800, 31.5200],
  ['VP-LZ-06', '飞凤镇',     105.9000, 31.6200],
  ['VP-LZ-07', '文成镇',     105.9600, 31.6000],
  ['VP-LZ-08', '双龙镇',     106.0200, 31.4800],
  ['VP-LZ-09', '思依镇',     105.8300, 31.5400],
  ['VP-LZ-10', '天宫乡',     105.9300, 31.4700],
];

const MODELS = ['M350', 'M30', 'M400'];

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
function rnd(min, max, digits = 1) {
  return Number((min + Math.random() * (max - min)).toFixed(digits));
}
function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}
function dt(offsetSec) {
  const d = new Date(Date.UTC(2026, 10, 30, 0, 0, 0) + offsetSec * 1000);
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

const lines = [];
lines.push('SET NAMES utf8mb4;');
lines.push('USE drone_twin;');
lines.push('DELETE FROM event_log; DELETE FROM task; DELETE FROM delivery_order; DELETE FROM drone; DELETE FROM vertiport;');

// ---- 起降点 ----
for (const [id, name, lon, lat] of PORTS) {
  lines.push(
    `INSERT INTO vertiport (id,name,lon,lat,alt_m,capacity,status) VALUES ('${id}','${name}',${lon},${lat},${rnd(300, 520)},4,'open');`
  );
}

// ---- 无人机 42 架 ----
const droneIds = [];
for (let i = 1; i <= 42; i++) {
  const id = `DRN-${pad(i, 4)}`;
  droneIds.push(id);
  const home = pick(PORTS)[0];
  const model = pick(MODELS);
  const battery = rnd(24, 100);
  const status = Math.random() < 0.8 ? 'enroute' : pick(['idle', 'charging', 'loading']);
  lines.push(
    `INSERT INTO drone (id,model,status,battery_pct,payload_kg,home_vertiport) VALUES ('${id}','${model}','${status}',${battery},${rnd(0, 4)},'${home}');`
  );
}

// ---- 订单 30 个 ----
for (let i = 1; i <= 30; i++) {
  const id = `ORD-20261130-${pad(i, 4)}`;
  const from = pick(PORTS)[0];
  let to = pick(PORTS)[0];
  while (to === from) to = pick(PORTS)[0];
  const priority = Math.random() < 0.25 ? 'urgent' : 'normal';
  const status = pick(['pending', 'assigned', 'in_flight', 'delivered', 'delivered']);
  const created = dt(i * 900);
  lines.push(
    `INSERT INTO delivery_order (id,priority,from_port,to_port,weight_kg,deadline,status,created_at) VALUES ('${id}','${priority}','${from}','${to}',${rnd(0.5, 5)},'${dt(i * 900 + 2400)}','${status}','${created}');`
  );
}

// ---- 任务 ----
const ACTIVE = ['assigned', 'takeoff', 'enroute', 'arrived'];
for (let i = 1; i <= 30; i++) {
  const tid = `TSK-20261130-${pad(i, 4)}`;
  const oid = `ORD-20261130-${pad(i, 4)}`;
  const did = droneIds[(i - 1) % droneIds.length];
  const status = pick(ACTIVE);
  const depart = dt(i * 900 + 300);
  const arrive = dt(i * 900 + 1500);
  lines.push(
    `INSERT INTO task (id,order_id,drone_id,status,planned_depart,planned_arrive,delay_sec) VALUES ('${tid}','${oid}','${did}','${status}','${depart}','${arrive}',${Math.floor(rnd(0, 420, 0))});`
  );
}

// ---- 事件 ----
const KINDS = ['low_battery', 'geofence', 'conflict', 'reroute', 'delay', 'dispatch'];
for (let i = 1; i <= 60; i++) {
  const kind = pick(KINDS);
  const did = pick(droneIds);
  const sev = kind === 'conflict' || kind === 'geofence' ? 3 : kind === 'low_battery' ? 2 : 1;
  lines.push(
    `INSERT INTO event_log (ts,drone_id,kind,severity,payload) VALUES ('${dt(i * 400)}','${did}','${kind}',${sev},'{"note":"demo"}');`
  );
}

fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
console.log(`已生成 ${OUT}，共 ${lines.length} 行`);
