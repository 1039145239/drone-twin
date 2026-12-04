const { pool } = require('../server/db');
const { readEnv } = require('../server/lib/env');
const { migrateDatabase } = require('../server/lib/migrations');

async function main() {
  try {
    readEnv();
    await migrateDatabase(pool, { onApplied: (filename) => console.log(`Applied ${filename}`) });
    console.log('Database migrations are up to date');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message, error.code || '');
  process.exitCode = 1;
});
