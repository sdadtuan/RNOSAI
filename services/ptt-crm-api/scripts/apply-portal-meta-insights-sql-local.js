const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');

const dbUrl = process.env.DATABASE_URL ?? '';
if (!dbUrl) {
  console.error('DATABASE_URL missing');
  process.exit(1);
}
const host = new URL(dbUrl.replace(/^postgresql:/, 'http:')).hostname;
if (host !== '127.0.0.1' && host !== 'localhost') {
  console.error('refuse: not local');
  process.exit(1);
}

const sqlPath = join(__dirname, '..', 'src', 'portal', 'sql', '01_portal_meta_insights.sql');
const sql = readFileSync(sqlPath, 'utf8');
const pool = new Pool({ connectionString: dbUrl });

pool
  .query(sql)
  .then(() => {
    console.log('01_portal_meta_insights.sql applied OK');
    return pool.end();
  })
  .catch((err) => {
    console.error(err.message);
    void pool.end();
    process.exit(1);
  });
