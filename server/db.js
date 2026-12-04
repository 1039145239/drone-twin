const mysql = require('mysql2/promise');
const { loadDotEnvFallback } = require('./lib/env');

loadDotEnvFallback();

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

async function runTransaction(run, readCommitted) {
  const connection = await pool.getConnection();
  try {
    if (readCommitted) await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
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

// Read group membership before and after row locking without reusing a stale snapshot.
function orderTransaction(run) {
  return trackOperation(runTransaction(run, true));
}

async function drainDatabase() {
  while (pendingOperations.size) await Promise.allSettled(pendingOperations);
}

async function testConnection() {
  const rows = await query('SELECT VERSION() AS v, @@character_set_server AS cs');
  return rows[0];
}

module.exports = { pool, query, testConnection, transaction, orderTransaction, drainDatabase };
