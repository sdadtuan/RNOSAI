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
    join(__dirname, '..', '..', '..', 'docs', 'specs', '2026-11-23-t498-task-schedule.sql'),
    'utf8',
  );
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const check = await pool.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = 'crm_impl_tasks' AND column_name IN ('scheduled_start_at', 'scheduled_due_at', 'due_overridden'))
          OR (table_name = 'crm_impl_plan_rows' AND column_name IN ('deadline_at', 'due_locked'))
        )
      ORDER BY table_name, column_name`,
  );
  console.log('APPLIED', check.rows.map((row) => row.column_name).join(','));
  await pool.end();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
