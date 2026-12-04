const mysql = require('mysql2/promise');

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

async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function transaction(run) {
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

async function testConnection() {
  const rows = await query('SELECT VERSION() AS v, @@character_set_server AS cs');
  return rows[0];
}

module.exports = { pool, query, testConnection, transaction };
