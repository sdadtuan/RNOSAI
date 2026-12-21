const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool
  .query(`SELECT updated_at, length(access_token_encrypted) AS enc_len FROM ptt_meta_business_token WHERE id = 'PTT'`)
  .then((r) => {
    console.log('rows', r.rowCount, r.rows[0] ?? null);
    return pool.end();
  })
  .catch((e) => {
    console.error(e.message);
    void pool.end();
    process.exit(1);
  });
