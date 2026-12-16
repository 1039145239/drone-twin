const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { loadDotEnvFallback, readEnv } = require('../server/lib/env');
const { applyMigrations } = require('../server/lib/migrations');
const { seedDemoFixtures } = require('./init-test-db');

const project = resolve(__dirname, '..');
const mysql = require(require.resolve('mysql2/promise', { paths: [resolve(project, 'server')] }));
const envPath = resolve(project, '.env');
const sessionId = process.env.DRONE_TWIN_TEMP_SESSION;
if (sessionId && !/^[0-9a-f]{32}$/.test(sessionId)) throw new Error('Invalid temporary demo identifier.');
const runtime = sessionId ? resolve(project, '.runtime', 'temporary-demos', sessionId) : resolve(project, '.runtime');
const setupSql = resolve(runtime, 'mysql-bootstrap.sql');
const ownerFile = resolve(runtime, 'mysql-managed.json');
loadDotEnvFallback(envPath);

const config = readEnv();
const connectionOptions = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'drone',
  password: process.env.DB_PASSWORD || 'drone123',
  database: process.env.DB_NAME || 'drone_twin',
  allowPublicKeyRetrieval: true,
  charset: 'utf8mb4',
  connectTimeout: 2500,
  multipleStatements: true,
};

function prepare() {
  if (connectionOptions.host !== '127.0.0.1' && connectionOptions.host !== 'localhost') {
    throw new Error('Automatic MySQL setup requires a local IPv4 connection.');
  }
  const { user, database } = connectionOptions;
  if (sessionId && (!existsSync(resolve(runtime, 'launcher-session.json')) || database !== 'drone_twin_demo' ||
      user !== 'drone_demo' || !process.env.DB_PASSWORD)) {
    throw new Error('Refusing to prepare a temporary database outside its launcher session.');
  }
  if (!/^[\w-]{1,32}$/.test(user) || user.toLowerCase() === 'root' || !/^[\w-]{1,64}$/.test(database) ||
      ['mysql', 'sys', 'information_schema', 'performance_schema'].includes(database.toLowerCase())) {
    throw new Error('Use a dedicated MySQL user and database with letters, numbers, underscores or hyphens.');
  }

  const old = existsSync(ownerFile) ? JSON.parse(readFileSync(ownerFile, 'utf8')) : null;
  if (old && (old.database !== database || old.user !== user || old.port !== connectionOptions.port)) {
    throw new Error('The launcher-managed database configuration changed during setup. Restore the original DB settings.');
  }
  const password = process.env.DB_PASSWORD || old?.generatedPassword || randomBytes(24).toString('hex');
  if (password === 'your_db_password' || /[\x00-\x1f]/.test(password)) {
    throw new Error('Set a valid DB_PASSWORD in .env or let the launcher generate its own configuration.');
  }
  if (existsSync(envPath) && !process.env.DB_PASSWORD) throw new Error('Set DB_PASSWORD in the existing .env file.');

  const owner = old || { user, port: connectionOptions.port, database, rootPassword: randomBytes(24).toString('hex'), generatedPassword: password };
  if (!old) writeFileSync(ownerFile, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  if (!sessionId && !existsSync(envPath)) {
    const template = readFileSync(resolve(project, '.env.example'), 'utf8');
    const values = { DB_HOST: '127.0.0.1', DB_PORT: connectionOptions.port, DB_USER: user, DB_PASSWORD: password, DB_NAME: database, PORT: config.port };
    const env = template.replace(/^(DB_HOST|DB_PORT|DB_USER|DB_PASSWORD|DB_NAME|PORT)=.*$/gm, (_, key) => `${key}=${values[key]}`);
    writeFileSync(envPath, env, { flag: 'wx', mode: 0o600 });
  }

  // The server executes this before accepting network connections on the new private data directory.
  const escapedPassword = password.replaceAll('\\', '\\\\').replaceAll("'", "''");
  const schemaGrant = database.replaceAll('_', '\\_');
  writeFileSync(setupSql, [
    `ALTER USER 'root'@'localhost' IDENTIFIED BY '${owner.rootPassword}';`,
    `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4;`,
    `CREATE USER IF NOT EXISTS '${user}'@'127.0.0.1' IDENTIFIED BY '${escapedPassword}';`,
    `ALTER USER '${user}'@'127.0.0.1' IDENTIFIED BY '${escapedPassword}';`,
    `GRANT ALL PRIVILEGES ON \`${schemaGrant}\`.* TO '${user}'@'127.0.0.1';`,
    '',
  ].join('\n'), { mode: 0o600 });
}

async function main() {
  const action = process.argv[2];
  if (action === 'config') {
    console.log(JSON.stringify({
      appPort: config.port,
      lanAddresses: [...require('../server/lib/lan').lanNetworks().keys()],
      dbHost: connectionOptions.host,
      dbPort: connectionOptions.port,
      localMySql: ['127.0.0.1', 'localhost'].includes(connectionOptions.host),
      hasDbConfig: Boolean(process.env.DB_PASSWORD),
      demoData: process.env.NODE_ENV !== 'production' && process.env.DEMO_MINIAPP_ENABLED !== 'false',
    }));
    return;
  }
  if (action === 'prepare') { prepare(); return; }
  if (action === 'probe-redis') {
    if (process.env.REDIS_ENABLED !== 'true') return;
    const { startRedis, getRedis, closeRedis } = require('../server/lib/redis');
    try {
      await startRedis();
      const client = getRedis();
      if (!client || await client.ping() !== 'PONG') throw new Error('Redis is not ready.');
    } finally {
      closeRedis();
    }
    return;
  }
  if (!['probe', 'seed'].includes(action)) throw new Error('Unknown launcher database operation.');

  if (action === 'seed') {
    const owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
    if (!existsSync(setupSql) || owner.port !== connectionOptions.port || owner.database !== connectionOptions.database ||
        owner.user !== connectionOptions.user || !['127.0.0.1', 'localhost'].includes(connectionOptions.host)) {
      throw new Error('Refusing to seed a database outside the launcher setup.');
    }
  }
  const connection = await mysql.createConnection(connectionOptions);
  try {
    if (action === 'probe') {
      await connection.query('SELECT 1');
      return;
    }
    await applyMigrations(connection);
    const [[{ seeded }]] = await connection.query('SELECT EXISTS (SELECT 1 FROM vertiport) AS seeded');
    if (!seeded) await seedDemoFixtures(connection);
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  // Database errors can contain a query, so print the code instead of credentials or SQL.
  console.error(error.code || error.message);
  process.exitCode = 1;
});
