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

async function upsert(pool, projectId, versionId, key, title, status) {
  const found = await pool.query(
    `SELECT id FROM crm_impl_tasks WHERE project_id = $1 AND source_key = $2`,
    [projectId, key],
  );
  if (found.rows[0]) {
    const id = Number(found.rows[0].id);
    await pool.query(
      `UPDATE crm_impl_tasks
          SET title = $2,
              status = $3,
              notes = 'SAMPLE t499',
              completed_at = NULL,
              accepted_at = NULL,
              actual_hours = 0,
              predecessor_task_ids = '{}'::bigint[],
              updated_at = NOW()
        WHERE id = $1`,
      [id, title, status],
    );
    return id;
  }
  const ins = await pool.query(
    `INSERT INTO crm_impl_tasks
       (project_id, plan_version_id, source_key, title, status, notes, predecessor_task_ids)
     VALUES ($1, $2, $3, $4, $5, 'SAMPLE t499', '{}'::bigint[])
     RETURNING id`,
    [projectId, versionId, key, title, status],
  );
  return Number(ins.rows[0].id);
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const project = await pool.query(`SELECT id FROM crm_impl_projects WHERE lead_id = 900000152`);
  const projectId = Number(project.rows[0]?.id);
  if (!projectId) throw new Error('no_project');
  const version = await pool.query(
    `SELECT plan_version_id FROM crm_impl_tasks WHERE project_id = $1 AND plan_version_id IS NOT NULL ORDER BY id LIMIT 1`,
    [projectId],
  );
  const versionId = Number(version.rows[0]?.plan_version_id);
  if (!versionId) throw new Error('no_version');
  const submitId = await upsert(pool, projectId, versionId, 'SAMPLE-T499-SUBMIT', 'SAMPLE t499 nộp', 'DANG_THUC_HIEN');
  const aId = await upsert(pool, projectId, versionId, 'SAMPLE-T499-A', 'SAMPLE t499 A', 'CHO_NHAN');
  const bId = await upsert(pool, projectId, versionId, 'SAMPLE-T499-B', 'SAMPLE t499 B', 'CHO_NHAN');
  await pool.query(`DELETE FROM crm_impl_task_logs WHERE task_id = $1`, [submitId]);
  await pool.query(`DELETE FROM crm_impl_task_submissions WHERE task_id = $1`, [submitId]);
  await pool.query(`UPDATE crm_impl_tasks SET predecessor_task_ids = $2::bigint[] WHERE id = $1`, [bId, [aId]]);
  console.log(`SUBMIT ${submitId}`);
  console.log(`A ${aId}`);
  console.log(`B ${bId}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
