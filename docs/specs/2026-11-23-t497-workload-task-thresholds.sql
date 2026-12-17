-- t497: workload status thresholds by open task count.
-- Pct columns stay in place and are unused by the status badge.
ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_free_max_tasks INTEGER NOT NULL DEFAULT 2;

ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_medium_max_tasks INTEGER NOT NULL DEFAULT 4;

ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_busy_max_tasks INTEGER NOT NULL DEFAULT 6;

UPDATE crm_impl_config
   SET workload_free_max_tasks = COALESCE(workload_free_max_tasks, 2),
       workload_medium_max_tasks = COALESCE(workload_medium_max_tasks, 4),
       workload_busy_max_tasks = COALESCE(workload_busy_max_tasks, 6)
 WHERE id = 1;
