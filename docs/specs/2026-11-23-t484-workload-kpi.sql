-- t484: workload thresholds on crm_impl_config (idempotent)
ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_free_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 50;

ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_medium_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 80;

ALTER TABLE crm_impl_config
  ADD COLUMN IF NOT EXISTS workload_busy_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 100;

UPDATE crm_impl_config
   SET workload_free_max_pct = COALESCE(workload_free_max_pct, 50),
       workload_medium_max_pct = COALESCE(workload_medium_max_pct, 80),
       workload_busy_max_pct = COALESCE(workload_busy_max_pct, 100)
 WHERE id = 1;