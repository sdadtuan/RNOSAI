-- t502: project planned window on plan versions (idempotent)
ALTER TABLE crm_impl_plan_versions
  ADD COLUMN IF NOT EXISTS planned_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS planned_end_at TIMESTAMPTZ;