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

const TZ = 'Asia/Ho_Chi_Minh';

async function explain(pool, label, sql, params = []) {
  const r = await pool.query(`EXPLAIN (FORMAT TEXT) ${sql}`, params);
  console.log(`\n-- ${label}`);
  for (const row of r.rows) console.log(row['QUERY PLAN']);
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const y = 2026;
  const m = 11;
  await explain(
    pool,
    'open task counts by staff (open_count is current, hoan_thanh is month-scoped)',
    `SELECT t.assignee_staff_id AS staff_id,
            COUNT(*) FILTER (WHERE t.status IN ('CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA'))::int AS open_count,
            COUNT(*) FILTER (
              WHERE t.status = 'HOAN_THANH'
                AND t.updated_at IS NOT NULL
                AND EXTRACT(YEAR FROM t.updated_at AT TIME ZONE $3::text) = $1::int
                AND EXTRACT(MONTH FROM t.updated_at AT TIME ZONE $3::text) = $2::int
            )::int AS hoan_thanh
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE t.assignee_staff_id IS NOT NULL
        AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
      GROUP BY t.assignee_staff_id`,
    [y, m, TZ],
  );
  await pool.end();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
