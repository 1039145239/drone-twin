const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');

(function loadDotEnvFallback() {
  const envPath = path.resolve(__dirname, '../.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!Object.hasOwn(process.env, key)) process.env[key] = val;
  }
})();

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'drone',
  password: process.env.DB_PASSWORD || 'drone123',
  database: process.env.DB_NAME || 'drone_twin',
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 8,
  dateStrings: false,
  // MySQL 8 默认 caching_sha2_password，本地无 TLS 时需要允许取公钥
  allowPublicKeyRetrieval: true,
});

const pendingOperations = new Set();

function trackOperation(work) {
  const operation = work.finally(() => pendingOperations.delete(operation));
  pendingOperations.add(operation);
  return operation;
}

async function query(sql, params = []) {
  return trackOperation(pool.execute(sql, params).then(([rows]) => rows));
}

async function runTransaction(run) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await run(async (sql, params = []) => {
      const [rows] = await connection.execute(sql, params);
      return rows;
    });
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function transaction(run) {
  return trackOperation(runTransaction(run));
}

async function drainDatabase() {
  while (pendingOperations.size) await Promise.allSettled(pendingOperations);
}

async function testConnection() {
  const rows = await query('SELECT VERSION() AS v, @@character_set_server AS cs');
  return rows[0];
}

module.exports = { pool, query, testConnection, transaction, drainDatabase };
