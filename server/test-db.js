const mysql = require('mysql2/promise');

(async () => {
  const conn = await mysql.createConnection({
    host: '127.0.0.1',
    port: 3306,
    user: 'drone',
    password: 'drone123',
    database: 'drone_twin',
    charset: 'utf8mb4',
  });

  const [ports] = await conn.query('SELECT id, name, lon, lat FROM vertiport ORDER BY id LIMIT 3');
  console.log('起降点抽样：');
  for (const p of ports) console.log(`  ${p.id}  ${p.name}  ${p.lon},${p.lat}`);

  const [[{ n: droneCount }]] = await conn.query('SELECT COUNT(*) AS n FROM drone');
  const [[{ n: eventCount }]] = await conn.query('SELECT COUNT(*) AS n FROM event_log');
  console.log(`无人机 ${droneCount} 架，事件 ${eventCount} 条`);

  const [recent] = await conn.query(
    'SELECT ts, drone_id, kind, severity FROM event_log ORDER BY ts DESC LIMIT 3'
  );
  console.log('最近事件：');
  for (const e of recent) console.log(`  ${e.ts.toISOString().slice(0, 19)}  ${e.drone_id}  ${e.kind}  sev=${e.severity}`);

  await conn.end();
  console.log('\n✅ Node 已经能读写 MySQL 了');
})().catch((e) => {
  console.error('❌ 连接失败：', e.message);
  process.exit(1);
});
