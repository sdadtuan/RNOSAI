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
  const sql = readFileSync(join(__dirname, '..', 'migrations', '20261217140000_ai_agent_orchestrator.sql'), 'utf8');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(sql);
  const check = await pool.query(
    "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('crm_ai_orch_settings','crm_ai_orch_deal_overrides','crm_ai_orch_runs','crm_ai_orch_steps','crm_ai_orch_events')",
  );
  await pool.end();
  console.log('APPLIED_AI_ORCH', check.rows[0].n === 5 ? 'ok' : JSON.stringify(check.rows[0]));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
