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
  const sqlPath = join(__dirname, '..', '..', '..', 'docs', 'specs', '2026-11-24-t502-plan-staffing.sql');
  const sql = readFileSync(sqlPath, 'utf8');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const cols = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'crm_impl_plan_versions' AND column_name LIKE 'planned_%'`,
  );
  console.log(
    't502 columns:',
    cols.rows.map((r) => r.column_name).join(', '),
  );
  await pool.end();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});