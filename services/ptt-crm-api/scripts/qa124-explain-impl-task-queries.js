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

const QUERIES = [
  ['tasks_by_project', `SELECT * FROM crm_impl_tasks WHERE project_id = 1 ORDER BY id`],
  ['tasks_by_assignee', `SELECT t.* FROM crm_impl_tasks t WHERE t.assignee_staff_id = 1 AND t.status <> 'HUY'`],
  ['committed_task_hours', `SELECT t.assignee_staff_id AS staff_id, SUM(GREATEST(COALESCE(t.planned_hours,0), COALESCE(t.actual_hours,0))) AS h FROM crm_impl_tasks t JOIN crm_impl_projects p ON p.id = t.project_id WHERE p.tasks_activated_at IS NOT NULL AND t.status <> 'HUY' GROUP BY t.assignee_staff_id`],
  ['task_logs', `SELECT * FROM crm_impl_task_logs WHERE task_id = 1 ORDER BY created_at ASC`],
  ['pending_submissions', `SELECT * FROM crm_impl_task_submissions WHERE task_id = 1 ORDER BY version_no`],
  ['accept_warn', `SELECT t.id FROM crm_impl_tasks t WHERE t.accept_overdue_warned_at IS NULL AND t.status = 'CHO_NHAN' AND t.accept_due_at < NOW()`],
  ['review_warn', `SELECT s.id FROM crm_impl_task_submissions s WHERE s.review_overdue_warned_at IS NULL AND s.review_status = 'pending' AND s.review_due_at < NOW()`],
];

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  for (const [name, sql] of QUERIES) {
    const r = await pool.query(`EXPLAIN (FORMAT TEXT) ${sql}`);
    console.log(`--- ${name} ---`);
    for (const row of r.rows) console.log(row['QUERY PLAN']);
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});