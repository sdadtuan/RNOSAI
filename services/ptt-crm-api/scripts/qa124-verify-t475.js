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

async function assigneeCandidates(client, roleId) {
  const cfgRes = await client.query(
    `SELECT standard_monthly_hours::float8 AS h FROM crm_impl_config WHERE id = 1`,
  );
  const cap = Number(cfgRes.rows[0]?.h ?? 198);
  const staffRes = await client.query(
    `SELECT s.id, s.name FROM crm_staff s
      WHERE s.active IS TRUE AND s.quote_role_id = $1 ORDER BY s.name`,
    [roleId],
  );
  return staffRes.rows.map((row) => ({
    staff_id: Number(row.id),
    name: String(row.name ?? ''),
    free_hours: cap,
  }));
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    const cov = await client.query(`
      SELECT r.role_id, COUNT(s.id) FILTER (WHERE s.active IS TRUE) AS n
        FROM crm_quote_roles r
        LEFT JOIN crm_staff s ON s.quote_role_id = r.role_id AND s.active IS TRUE
       GROUP BY r.role_id
       ORDER BY r.role_id`);
    console.log('COVERAGE_BY_ROLE');
    for (const row of cov.rows) console.log(`${row.role_id}\t${row.n}`);

    const samples = await client.query(`
      SELECT id, name, quote_role_id, job_title, monthly_salary_vnd,
             can_receive_project, internal_code
        FROM crm_staff
       WHERE internal_code LIKE 'SAMPLE-%'
       ORDER BY quote_role_id, id`);
    console.log('SAMPLE_ROWS', JSON.stringify(samples.rows));

    const mapped = await client.query(`
      SELECT s.id, s.name, s.quote_role_id
        FROM crm_staff s
       WHERE s.active IS TRUE
         AND s.quote_role_id IS NOT NULL
         AND s.notes LIKE '%gán vai trò từ thư viện%'
         AND s.internal_code NOT LIKE 'SAMPLE-%'
       ORDER BY s.id`);
    console.log('MAPPED_EXISTING', JSON.stringify(mapped.rows));

    const roles = await client.query(`SELECT role_id FROM crm_quote_roles ORDER BY role_id`);
    console.log('ASSIGNEE_CANDIDATES');
    for (const r of roles.rows) {
      const c = await assigneeCandidates(client, r.role_id);
      console.log(
        `${r.role_id}\t${c.length}\t${c.map((x) => `${x.name}#${x.staff_id}(${x.free_hours}h)`).join('; ')}`,
      );
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});