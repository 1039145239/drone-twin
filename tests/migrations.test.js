const assert = require('node:assert/strict');
const { test } = require('node:test');
const { applyMigrations, migrateDatabase } = require('../server/lib/migrations');
const { pool, query } = require('../server/db');

function legacyConnection() {
  const ledger = [];
  const missing = new Set(['confirm_status', 'dispatch_hold']);
  const ddl = [];
  let interrupt = true;
  let releases = 0;
  return {
    ledger, ddl,
    get releases() { return releases; },
    async query(sql) {
      if (sql.startsWith('SELECT SHA2')) return [[{ name: 'test-migration-lock' }]];
      if (sql.startsWith('SELECT version')) return [ledger];
      const column = sql.match(/ADD COLUMN (\w+)/)?.[1];
      if (column) {
        if (column === 'dispatch_hold' && interrupt) {
          interrupt = false;
          throw Object.assign(new Error('interrupted DDL'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
        }
        assert.ok(missing.delete(column), 'an already applied DDL step was repeated');
        ddl.push(column);
      }
      return [[]];
    },
    async execute(sql, params) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) { releases++; return [[{}]]; }
      if (sql.includes('information_schema.STATISTICS')) return [[{}]];
      if (sql.includes('information_schema.COLUMNS')) return [missing.has(params[1]) ? [] : [{ kind: 'varchar', width: 200 }]];
      if (sql.startsWith('INSERT INTO schema_migration')) {
        const [version, filename, checksum] = params;
        ledger.push({ version, filename, checksum });
        return [{}];
      }
      assert.fail(`unexpected migration query ${sql}`);
    },
  };
}

test('versioned SQL resumes after partial DDL, and checks recorded file hashes before applying more work', async () => {
  const connection = legacyConnection();
  await assert.rejects(applyMigrations(connection), { code: 'ER_LOCK_WAIT_TIMEOUT', migration: '0002_upgrade_v2_columns.sql' });
  assert.deepEqual(connection.ledger.map((entry) => entry.version), [1]);
  assert.deepEqual(connection.ddl, ['confirm_status']);

  await applyMigrations(connection);
  assert.deepEqual(connection.ledger.map((entry) => entry.version).slice(0, 3), [1, 2, 3]);
  assert.deepEqual(connection.ddl, ['confirm_status', 'dispatch_hold']);
  assert.equal(connection.releases, 2);

  connection.ledger[0].checksum = 'wrong';
  await assert.rejects(applyMigrations(connection), /history differs at version 1/);
  assert.equal(connection.releases, 3);
});

test('reapplying the migrations to the running MySQL database leaves its history unchanged', async (t) => {
  t.after(() => pool.end());
  const before = await query('SELECT version, checksum, applied_at FROM schema_migration ORDER BY version');
  assert.ok(before.length >= 3);
  const unexpected = () => assert.fail('the running server has already applied every migration');
  await Promise.all([migrateDatabase(pool, { onApplied: unexpected }), migrateDatabase(pool, { onApplied: unexpected })]);
  assert.deepEqual(await query('SELECT version, checksum, applied_at FROM schema_migration ORDER BY version'), before);
});
