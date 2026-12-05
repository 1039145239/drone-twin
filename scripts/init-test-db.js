const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const mysql = require(require.resolve('mysql2/promise', { paths: [resolve(__dirname, '../server')] }));
const { applyMigrations } = require('../server/lib/migrations');
const { loadDotEnvFallback } = require('../server/lib/env');

const fixtures = ['seed_v2.sql', 'config.sql'];

async function seedDemoFixtures(connection) {
  await connection.beginTransaction();
  try {
    for (const fixture of fixtures) {
      const sql = await readFile(resolve(__dirname, '../db', fixture), 'utf8');
      // Migrations already created these tables. Keep fixture writes transactional.
      const statements = sql
        .replace(/^(?:USE drone_twin|DELETE FROM \w+);[ \t]*\r?$/gim, '')
        .replace(/^CREATE TABLE IF NOT EXISTS (?:config|capacity_snapshot) \([\s\S]*?;\r?$/gim, '');
      try {
        await connection.query(statements);
      } catch (error) {
        throw new Error(`${fixture}: ${error.message}`, { cause: error });
      }
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function initializeTestDatabase() {
  loadDotEnvFallback();
  const { DB_HOST = '127.0.0.1', DB_PORT = '3306', DB_NAME, DB_USER, DB_PASSWORD } = process.env;
  if (!DB_NAME || !DB_USER || DB_PASSWORD === undefined) {
    throw new Error('Set DB_NAME, DB_USER and DB_PASSWORD for an existing empty test database.');
  }
  const port = Number(DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be a TCP port from 1 to 65535.');
  }

  const connection = await mysql.createConnection({
    host: DB_HOST,
    port,
    database: DB_NAME,
    user: DB_USER,
    password: DB_PASSWORD,
    charset: 'utf8mb4',
    allowPublicKeyRetrieval: true,
    multipleStatements: true,
  });
  try {
    const [[{ tableCount }]] = await connection.query(
      'SELECT COUNT(*) AS tableCount FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    if (Number(tableCount) !== 0) {
      throw new Error('The selected test database already contains tables or views. Select a new empty database.');
    }

    await applyMigrations(connection, { onApplied: (filename) => console.log(`Applied ${filename}`) });
    await seedDemoFixtures(connection);
    console.log(`Initialized empty MySQL test database ${DB_NAME} with ${fixtures.join(', ')}`);
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  initializeTestDatabase().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { seedDemoFixtures };
