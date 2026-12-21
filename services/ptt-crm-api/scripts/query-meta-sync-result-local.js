const { Pool } = require('pg');
const clientId = '4286e56e-2618-4d4e-bf05-5ea04837fe05';
const account = '2851562731715962';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
(async () => {
  const agg = await pool.query(
    `SELECT insight_level, COUNT(*)::int AS c,
            MIN(performance_date)::text AS min_d, MAX(performance_date)::text AS max_d,
            ROUND(SUM(spend)::numeric,2) AS spend
     FROM daily_performance
     WHERE client_id = $1::uuid
       AND regexp_replace(COALESCE(external_account_id,''), '^act_', '') = $2
     GROUP BY 1 ORDER BY 1`,
    [clientId, account],
  );
  console.log('daily_performance:', JSON.stringify(agg.rows, null, 2));
  const st = await pool.query(
    `SELECT last_synced_at, last_error, last_since, last_until, rows_upserted FROM meta_ad_account_sync_state
     WHERE client_id = $1::uuid AND external_account_id = $2`,
    [clientId, account],
  );
  console.log('sync_state:', st.rows[0] ?? null);
  await pool.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
