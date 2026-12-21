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
  const sqlPath = join(__dirname, '..', '..', '..', 'docs', 'specs', '2026-11-23-sample-staff-roles.sql');
  const sql = readFileSync(sqlPath, 'utf8');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const cov = await pool.query(`
    SELECT r.role_id,
           COUNT(s.id) FILTER (WHERE s.active IS TRUE) AS active_staff
      FROM crm_quote_roles r
      LEFT JOIN crm_staff s ON s.quote_role_id = r.role_id AND s.active IS TRUE
     GROUP BY r.role_id
     HAVING COUNT(s.id) FILTER (WHERE s.active IS TRUE) < 1
     ORDER BY r.role_id`);
  await pool.end();
  if (cov.rows.length) {
    console.error('MISSING_COVERAGE', cov.rows);
    process.exit(1);
  }
  console.log('APPLIED_SAMPLE_STAFF_ROLES ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});