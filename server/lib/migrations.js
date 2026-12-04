const { createHash } = require('node:crypto');
const { readdir, readFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');

const DIRECTORY = resolve(__dirname, '../../db/migrations');
const FILENAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const GUARD = /^(missing-column|missing-index|enum-column|short-column) (\w+) (\w+)(?: (\d+))?$/;

function readSteps(source, file) {
  const [preamble, ...blocks] = source.split(/^-- migrate:step\b/m);
  if (!blocks.length || preamble.split('\n').some((line) => line.trim() && !line.startsWith('--'))) {
    throw new Error(`Missing migration step in ${file}`);
  }
  return blocks.map((block) => {
    const newline = block.indexOf('\n');
    const condition = block.slice(0, newline).trim();
    const sql = block.slice(newline + 1).trim();
    const guard = condition.match(GUARD);
    if (newline < 0 || !sql || (condition && (!guard || (guard[1] === 'short-column') !== Boolean(guard[4])))) {
      throw new Error(`Invalid migration step in ${file}`);
    }
    return { sql, guard };
  });
}

async function readMigrations(directory) {
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
  if (!files.length) throw new Error('No SQL migrations found');
  return Promise.all(files.map(async (file, index) => {
    const version = Number(file.match(FILENAME)?.[1]);
    if (version !== index + 1) throw new Error(`Invalid or out-of-order SQL migration: ${file}`);
    const source = (await readFile(join(directory, file), 'utf8')).replace(/\r\n/g, '\n');
    const checksum = createHash('sha256').update(source).digest('hex');
    return { version, file, checksum, steps: readSteps(source, file) };
  }));
}

async function shouldRun(connection, guard) {
  if (!guard) return true;
  const [, condition, table, name, width] = guard;
  if (condition === 'missing-index') {
    const [rows] = await connection.execute(
      `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?`,
      [table, name]
    );
    return rows.length === 0;
  }
  const [[column]] = await connection.execute(
    `SELECT DATA_TYPE AS kind, CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, name]
  );
  if (condition === 'missing-column') return !column;
  if (!column) throw new Error(`Migration requires column ${table}.${name}`);
  if (condition === 'enum-column') return column.kind === 'enum';
  return Number(column.width) < Number(width);
}

async function applyMigrations(connection, { directory = DIRECTORY, onApplied = () => {} } = {}) {
  const migrations = await readMigrations(directory);
  const [[{ name }]] = await connection.query("SELECT SHA2(CONCAT('drone-twin:migrations:', DATABASE()), 256) AS name");
  const [[{ acquired }]] = await connection.execute('SELECT GET_LOCK(?, 30) AS acquired', [name]);
  if (acquired !== 1) throw new Error('Could not acquire the database migration lock');
  try {
    await connection.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      version INT UNSIGNED PRIMARY KEY,
      filename VARCHAR(128) NOT NULL,
      checksum CHAR(64) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const [applied] = await connection.query('SELECT version, filename, checksum FROM schema_migration ORDER BY version');
    for (const [index, entry] of applied.entries()) {
      const migration = migrations[index];
      if (!migration || entry.version !== migration.version || entry.filename !== migration.file || entry.checksum !== migration.checksum) {
        throw new Error(`Database migration history differs at version ${entry.version}`);
      }
    }
    for (const migration of migrations.slice(applied.length)) {
      try {
        for (const { sql, guard } of migration.steps) {
          if (await shouldRun(connection, guard)) await connection.query(sql);
        }
        await connection.execute('INSERT INTO schema_migration (version, filename, checksum) VALUES (?, ?, ?)',
          [migration.version, migration.file, migration.checksum]);
      } catch (error) {
        throw Object.assign(new Error(`Migration failed: ${migration.file}`, { cause: error }), {
          code: error.code || 'MIGRATION_FAILED', migration: migration.file,
        });
      }
      onApplied(migration.file);
    }
  } finally {
    try {
      await connection.execute('SELECT RELEASE_LOCK(?)', [name]);
    } catch (error) {
      // Never return a connection with an advisory lock still held to a pool.
      connection.destroy();
      throw error;
    }
  }
}

async function migrateDatabase(pool, options) {
  const connection = await pool.getConnection();
  try {
    await applyMigrations(connection, options);
  } finally {
    connection.release();
  }
}

module.exports = { applyMigrations, migrateDatabase };
