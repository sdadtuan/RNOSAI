-- t499: predecessor links on plan rows and on tasks.
-- A waiting task stays status CHO_NHAN. Open-task workload (t497) still counts it.
-- Idempotent.

ALTER TABLE crm_impl_plan_rows
  ADD COLUMN IF NOT EXISTS predecessor_row_ids BIGINT[] NOT NULL DEFAULT '{}';

ALTER TABLE crm_impl_tasks
  ADD COLUMN IF NOT EXISTS predecessor_task_ids BIGINT[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS crm_impl_tasks_predecessor_gin
  ON crm_impl_tasks USING GIN (predecessor_task_ids);
