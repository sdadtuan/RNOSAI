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
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const roles = await pool.query(
    'SELECT role_id, name, applied_hourly, position_code FROM crm_quote_roles ORDER BY role_id',
  );
  console.log('QUOTE_ROLES', JSON.stringify(roles.rows));
  const cov = await pool.query(`
    SELECT r.role_id, COUNT(s.id) FILTER (WHERE s.active IS TRUE) AS active_staff
    FROM crm_quote_roles r
    LEFT JOIN crm_staff s ON s.quote_role_id = r.role_id AND s.active IS TRUE
    GROUP BY r.role_id ORDER BY r.role_id`);
  console.log('COVERAGE', JSON.stringify(cov.rows));
  const pos = await pool.query('SELECT id, code, name, active FROM crm_positions ORDER BY code');
  console.log('POSITIONS', JSON.stringify(pos.rows));
  const nullRole = await pool.query(`
    SELECT id, name, job_title, internal_code, quote_role_id, position_id
    FROM crm_staff WHERE quote_role_id IS NULL AND active
    ORDER BY id LIMIT 30`);
  console.log('NULL_ROLE_STAFF', JSON.stringify(nullRole.rows));
  const hours = await pool.query('SELECT standard_monthly_hours FROM crm_impl_config WHERE id=1');
  console.log('STD_HOURS', hours.rows[0]);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});