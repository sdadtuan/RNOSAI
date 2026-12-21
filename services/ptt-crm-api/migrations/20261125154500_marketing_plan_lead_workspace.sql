-- Marketing Plan theo Lead: workflow, CEO review history, gate for new official plans only.
-- Existing official plans keep mp_gate_required = FALSE (leads already in Triển khai are not gated).

ALTER TABLE crm_marketing_plans
  ADD COLUMN IF NOT EXISTS mp_workflow_status TEXT NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS mp_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mp_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_sla_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_approved_by TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mp_returned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mp_return_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mp_gate_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS mp_sections_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS crm_marketing_plan_reviews (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES crm_marketing_plans(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  sla_due_at TIMESTAMPTZ,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crm_mp_reviews_plan
  ON crm_marketing_plan_reviews (plan_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_mp_official_lead
  ON crm_marketing_plans (lead_id, plan_kind)
  WHERE lead_id IS NOT NULL;
