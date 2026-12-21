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
  const monthYyyyMm = '2026-11';

  await explain(
    pool,
    'monthly planned hours by staff',
    `SELECT t.assignee_staff_id AS staff_id, COALESCE(SUM(COALESCE(t.planned_hours, 0)), 0)::float8 AS h
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE t.status <> 'HUY'
        AND t.assignee_staff_id IS NOT NULL
        AND t.deadline IS NOT NULL
        AND EXTRACT(YEAR FROM t.deadline::date) = $1::int
        AND EXTRACT(MONTH FROM t.deadline::date) = $2::int
      GROUP BY t.assignee_staff_id`,
    [y, m],
  );

  await explain(
    pool,
    'monthly actual hours by assignee',
    `SELECT t.assignee_staff_id AS staff_id,
            COALESCE(SUM(COALESCE(l.hours, 0)), 0)::float8 AS h
       FROM crm_impl_task_logs l
       JOIN crm_impl_tasks t ON t.id = l.task_id
      WHERE l.log_type = 'hours'
        AND to_char(l.created_at AT TIME ZONE $2::text, 'YYYY-MM') = $1::text
        AND t.assignee_staff_id IS NOT NULL
      GROUP BY t.assignee_staff_id`,
    [monthYyyyMm, TZ],
  );

  await explain(
    pool,
    'committed hours (Phase 4)',
    `SELECT t.assignee_staff_id AS staff_id,
            COALESCE(SUM(GREATEST(COALESCE(t.planned_hours, 0), COALESCE(t.actual_hours, 0))), 0)::float8 AS h
       FROM crm_impl_tasks t
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE pr.tasks_activated_at IS NOT NULL
        AND t.status <> 'HUY'
        AND t.assignee_staff_id IS NOT NULL
        AND pr.status NOT IN ('COMPLETED', 'CANCELLED')
      GROUP BY t.assignee_staff_id`,
  );

  await explain(
    pool,
    'impl KPI revision rollup (no staff filter)',
    `SELECT t.assignee_staff_id AS staff_id, COUNT(*)::int AS c
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
      WHERE s.review_status = 'returned'
        AND s.reviewed_at IS NOT NULL
        AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
        AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int
      GROUP BY t.assignee_staff_id`,
    [TZ, y, m],
  );

  await explain(
    pool,
    'impl KPI revision rollup (staff_id=2)',
    `SELECT t.assignee_staff_id AS staff_id, COUNT(*)::int AS c
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
      WHERE s.review_status = 'returned'
        AND s.reviewed_at IS NOT NULL
        AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
        AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int
        AND t.assignee_staff_id = $4::bigint
      GROUP BY t.assignee_staff_id`,
    [TZ, y, m, 2],
  );

  await explain(
    pool,
    'impl KPI leader review SLA (no staff filter)',
    `SELECT pr.marketing_leader_id AS staff_id,
            COUNT(*) FILTER (WHERE s.reviewed_at IS NOT NULL)::int AS reviewed
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE pr.marketing_leader_id IS NOT NULL
        AND s.reviewed_at IS NOT NULL
        AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
        AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int
      GROUP BY pr.marketing_leader_id`,
    [TZ, y, m],
  );

  await explain(
    pool,
    'impl KPI leader review SLA (staff_id filter)',
    `SELECT pr.marketing_leader_id AS staff_id,
            COUNT(*) FILTER (WHERE s.reviewed_at IS NOT NULL)::int AS reviewed
       FROM crm_impl_task_submissions s
       JOIN crm_impl_tasks t ON t.id = s.task_id
       JOIN crm_impl_projects pr ON pr.id = t.project_id
      WHERE pr.marketing_leader_id IS NOT NULL
        AND s.reviewed_at IS NOT NULL
        AND EXTRACT(YEAR FROM s.reviewed_at AT TIME ZONE $1::text) = $2::int
        AND EXTRACT(MONTH FROM s.reviewed_at AT TIME ZONE $1::text) = $3::int
        AND pr.marketing_leader_id = $4::bigint
      GROUP BY pr.marketing_leader_id`,
    [TZ, y, m, 2],
  );

  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});