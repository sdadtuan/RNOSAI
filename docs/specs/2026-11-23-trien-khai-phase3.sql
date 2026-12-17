-- Phase 3 — Flow C (Kế hoạch Marketing + CEO duyệt). Idempotent, LOCAL only.

ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS project_code TEXT;

CREATE TABLE IF NOT EXISTS crm_impl_plans (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL UNIQUE REFERENCES crm_impl_projects (id) ON DELETE CASCADE,
  effective_version_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crm_impl_plan_versions (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES crm_impl_plans (id) ON DELETE CASCADE,
  version_label TEXT NOT NULL,
  status TEXT NOT NULL,
  is_change_request BOOLEAN NOT NULL DEFAULT FALSE,
  change_reason TEXT,
  created_by BIGINT REFERENCES crm_staff (id),
  submitted_at TIMESTAMPTZ,
  submitted_by BIGINT REFERENCES crm_staff (id),
  reviewed_at TIMESTAMPTZ,
  reviewed_by BIGINT REFERENCES crm_staff (id),
  review_comment TEXT,
  xlsx_path TEXT,
  xlsx_generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT crm_impl_plan_versions_status_chk
    CHECK (status IN ('draft', 'submitted', 'returned', 'approved', 'superseded')),
  CONSTRAINT crm_impl_plan_versions_label_uniq UNIQUE (plan_id, version_label)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_impl_plan_versions_one_editable_per_plan
  ON crm_impl_plan_versions (plan_id)
  WHERE status = 'draft';

CREATE TABLE IF NOT EXISTS crm_impl_plan_rows (
  id BIGSERIAL PRIMARY KEY,
  version_id BIGINT NOT NULL REFERENCES crm_impl_plan_versions (id) ON DELETE CASCADE,
  sort_order INT NOT NULL DEFAULT 0,
  group_code TEXT,
  group_name TEXT,
  item_code TEXT,
  title TEXT NOT NULL,
  qty NUMERIC(10, 2) NOT NULL DEFAULT 1,
  role_id TEXT,
  assignee_staff_id BIGINT REFERENCES crm_staff (id),
  deadline DATE,
  acceptance_criteria TEXT,
  notes TEXT,
  planned_hours NUMERIC(10, 2),
  source TEXT NOT NULL DEFAULT 'custom',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT crm_impl_plan_rows_source_chk
    CHECK (source IN ('quote', 'library', 'custom'))
);

CREATE INDEX IF NOT EXISTS crm_impl_plan_rows_version_idx ON crm_impl_plan_rows (version_id, sort_order);