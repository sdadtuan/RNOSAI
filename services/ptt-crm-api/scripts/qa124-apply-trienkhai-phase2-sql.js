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
  const sqlPath = join(__dirname, '..', '..', '..', 'docs', 'specs', '2026-11-23-trien-khai-phase2.sql');
  const sql = readFileSync(sqlPath, 'utf8');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const check = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables WHERE table_name = 'crm_impl_project_invites'
     ) AS ok`,
  );
  await pool.end();
  console.log('APPLIED_PHASE2', check.rows[0]?.ok === true ? 'ok' : 'partial');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});