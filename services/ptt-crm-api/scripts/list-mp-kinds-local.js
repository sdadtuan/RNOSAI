const { Pool } = require('pg');
const { readFileSync } = require('fs');
const { join } = require('path');
const envPath = join(__dirname, '..', '.env');
for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
  if (m) process.env.DATABASE_URL = m[1].trim().replace(/^['"]|['"]$/g, '');
}
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const r = await pool.query(`
    SELECT plan_kind, COUNT(*)::int AS n,
           COUNT(*) FILTER (WHERE lead_id IS NOT NULL)::int AS with_lead,
           COUNT(*) FILTER (WHERE mp_gate_required IS TRUE)::int AS gated
    FROM crm_marketing_plans
    GROUP BY plan_kind
    ORDER BY plan_kind`);
  console.log(JSON.stringify(r.rows, null, 2));
  const samples = await pool.query(`
    SELECT id, name, plan_kind, lead_id, status, mp_workflow_status, mp_gate_required
    FROM crm_marketing_plans
    WHERE plan_kind IN ('official','preliminary')
    ORDER BY id DESC LIMIT 8`);
  console.log('SAMPLES', JSON.stringify(samples.rows, null, 2));
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
