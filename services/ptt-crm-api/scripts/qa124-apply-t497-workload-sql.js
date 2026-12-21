'use strict';
const { Pool } = require('pg');
const { readFileSync } = require('fs');
const { join } = require('path');

if (!process.env.DATABASE_URL) {
  const envPath = join(__dirname, '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
    if (m) process.env.DATABASE_URL = m[1].trim();
  }
}

async function main() {
  const sql = readFileSync(
    join(__dirname, '..', '..', '..', 'docs', 'specs', '2026-11-23-t497-workload-task-thresholds.sql'),
    'utf8',
  );
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const check = await pool.query(
    `SELECT workload_free_max_tasks, workload_medium_max_tasks, workload_busy_max_tasks
       FROM crm_impl_config WHERE id = 1`,
  );
  console.log('APPLIED', check.rows[0]);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
