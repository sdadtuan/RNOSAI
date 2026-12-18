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

const MIGRATIONS = [
  '20261217140000_ai_agent_orchestrator.sql',
  '20261217153000_ai_orch_provider_gemini.sql',
  '20261217160000_ai_orch_custom_provider.sql',
  '20261217170000_ai_orch_provider_failover.sql',
  '20261218090000_ai_staff_agents.sql',
  '20261218100000_ai_marketing_leader.sql',
  '20261218110000_ai_role_staff_and_toggle.sql',
];

async function main() {
  // Safety: only allow a local database unless --allow-nonlocal is passed (not intended).
  let host = '';
  try { host = new URL(process.env.DATABASE_URL).hostname; } catch (_) { host = ''; }
  const local = ['localhost', '127.0.0.1', '::1', '[::1]', ''].includes(host);
  if (!local && !process.argv.includes('--allow-nonlocal')) {
    console.error('REFUSED: DATABASE_URL host is not local. This script applies to the LOCAL database only.');
    process.exit(2);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  for (const f of MIGRATIONS) {
    const sql = readFileSync(join(__dirname, '..', 'migrations', f), 'utf8');
    await pool.query(sql);
    console.log('APPLIED', f);
  }
  const check = await pool.query(
    "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('crm_ai_orch_settings','crm_ai_orch_deal_overrides','crm_ai_orch_runs','crm_ai_orch_steps','crm_ai_orch_events')",
  );
  const cols = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name='crm_ai_orch_settings' AND column_name IN ('llm_provider','stage_providers_json','openai_model','gemini_model','gemini_fallback_openai','gemini_api_key_enc','gemini_key_last4','gemini_key_updated_by','gemini_key_updated_at','custom_base_url','custom_model','custom_fallback_openai','custom_api_key_enc','custom_key_last4','custom_key_updated_by','custom_key_updated_at')",
  );
  const st = await pool.query("SELECT llm_provider, openai_model, gemini_model, gemini_fallback_openai, custom_base_url, custom_model, (gemini_api_key_enc IS NOT NULL) AS has_gemini_key, (custom_api_key_enc IS NOT NULL) AS has_custom_key FROM crm_ai_orch_settings LIMIT 1").catch(() => ({ rows: [] }));
  const ai = await pool.query(
    "SELECT s.id, s.name, s.agent_persona, s.can_receive_solution, (u.id IS NOT NULL) AS has_identity FROM crm_staff s LEFT JOIN staff_users u ON lower(u.email) = lower(s.email) WHERE COALESCE(s.is_ai_agent, FALSE) ORDER BY s.id",
  ).catch(() => ({ rows: [] }));
  await pool.end();
  const ok = check.rows[0].n === 5 && cols.rows.length === 16;
  console.log('APPLIED_AI_ORCH', ok ? 'ok' : JSON.stringify({ tables: check.rows[0].n, cols: cols.rows.map((r) => r.column_name) }));
  if (st.rows[0]) console.log('SETTINGS', JSON.stringify(st.rows[0]));
  console.log('AI_STAFF', JSON.stringify(ai.rows));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
