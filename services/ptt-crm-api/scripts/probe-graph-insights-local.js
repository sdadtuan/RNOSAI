const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const { decryptAccessToken, vaultConfigured } = require('../dist/agency/token-vault.util');

function loadDotEnv() {
  const path = join(__dirname, '..', '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    if (process.env[key]) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

loadDotEnv();

(async () => {
  if (!vaultConfigured()) {
    console.log('vault_not_configured');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const r = await pool.query(`SELECT access_token_encrypted FROM ptt_meta_business_token WHERE id='PTT'`);
  const enc = r.rows[0]?.access_token_encrypted;
  if (!enc) {
    console.log('no_token_row');
    process.exit(1);
  }
  const token = decryptAccessToken(enc);
  if (!token) {
    console.log('decrypt_failed');
    process.exit(1);
  }
  const act = 'act_2851562731715962';
  const metaRes = await fetch(
    `https://graph.facebook.com/v21.0/${act}?fields=id,name,account_status,currency&access_token=${encodeURIComponent(token)}`,
  );
  const meta = await metaRes.json();
  if (meta.error) {
    const e = meta.error;
    console.log(
      JSON.stringify({
        account_meta: 'error',
        message: e.message,
        code: e.code,
        error_subcode: e.error_subcode,
        type: e.type,
        fbtrace_id: e.fbtrace_id,
      }),
    );
  } else {
    console.log(JSON.stringify({ account_meta: 'ok', id: meta.id, name: meta.name, status: meta.account_status }));
  }
  const params = new URLSearchParams({
    fields: 'spend,impressions,date_start,campaign_id,campaign_name',
    level: 'account',
    time_increment: '1',
    time_range: JSON.stringify({ since: '2026-08-01', until: '2026-11-11' }),
    limit: '10',
    access_token: token,
  });
  const url = `https://graph.facebook.com/v21.0/${act}/insights?${params}`;
  const res = await fetch(url);
  const body = await res.json();
  if (body.error) {
    const e = body.error;
    console.log(
      JSON.stringify({
        ok: false,
        message: e.message,
        code: e.code,
        error_subcode: e.error_subcode,
        type: e.type,
        fbtrace_id: e.fbtrace_id,
      }),
    );
  } else {
    console.log(JSON.stringify({ ok: true, rows: (body.data || []).length, sample_date: body.data?.[0]?.date_start ?? null }));
  }
  await pool.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
