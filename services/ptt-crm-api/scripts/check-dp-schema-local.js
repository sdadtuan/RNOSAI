const { Pool } = require('pg');
const p = new Pool({ connectionString: process.env.DATABASE_URL });
(async () => {
  const host = new URL(process.env.DATABASE_URL.replace(/^postgresql:/, 'http:')).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.error('refuse: not local');
    process.exit(1);
  }
  const r = await p.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name='daily_performance' ORDER BY ordinal_position`,
  );
  console.log('daily_performance:', r.rows.map((x) => x.column_name).join(','));
  const b = await p.query(`SELECT to_regclass('daily_performance_breakdown') as t`);
  console.log('breakdown_table:', b.rows[0].t);
  const c = await p.query(
    `SELECT conname FROM pg_constraint WHERE conrelid = 'daily_performance'::regclass AND contype = 'u'`,
  );
  console.log('unique_constraints:', c.rows.map((x) => x.conname).join(','));
  await p.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
