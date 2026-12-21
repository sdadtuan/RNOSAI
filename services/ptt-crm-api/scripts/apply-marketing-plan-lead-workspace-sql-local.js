'use strict';
const { Pool } = require('pg');
const { readFileSync } = require('fs');
const { join } = require('path');

if (!process.env.DATABASE_URL) {
  const envPath = join(__dirname, '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
    if (m) process.env.DATABASE_URL = m[1].trim().replace(/^['"]|['"]$/g, '');
  }
}

async function main() {
  const sqlPath = join(__dirname, '..', 'migrations', '20261125154500_marketing_plan_lead_workspace.sql');
  const sql = readFileSync(sqlPath, 'utf8');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const check = await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='crm_marketing_plans' AND column_name='mp_gate_required') AS col_ok,
      EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='crm_marketing_plan_reviews') AS reviews_ok
  `);
  await pool.end();
  const row = check.rows[0];
  console.log('APPLIED_MP_WORKSPACE', row.col_ok === true && row.reviews_ok === true ? 'ok' : JSON.stringify(row));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
