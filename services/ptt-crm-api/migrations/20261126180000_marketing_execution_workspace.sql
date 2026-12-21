-- Marketing Execution Workspace (Triển khai 12 tab) theo Lead.
-- Kích hoạt khi Marketing Leader bấm "Triển Khai" sau khi CEO duyệt Marketing Plan.
-- Idempotent: an toàn khi chạy lại; API cũng tự ensure khi khởi động.

CREATE TABLE IF NOT EXISTS crm_mx_workspaces (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL UNIQUE,
  plan_id BIGINT,
  project_id BIGINT,
  mp_version INTEGER NOT NULL DEFAULT 0,
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_by TEXT NOT NULL DEFAULT '',
  activated_by_staff_id BIGINT,
  cycle_start DATE,
  cycle_end DATE,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crm_mx_items (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  group_code TEXT,
  task_id BIGINT,
  assignee_staff_id BIGINT,
  channel TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned',
  due_date DATE,
  handoff_date DATE,
  publish_at TIMESTAMPTZ,
  cost_vnd BIGINT NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  brief_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT crm_mx_items_kind_chk CHECK (kind IN ('content', 'media', 'ads', 'crm')),
  CONSTRAINT crm_mx_items_code_uq UNIQUE (lead_id, code)
);
CREATE INDEX IF NOT EXISTS idx_crm_mx_items_lead_kind ON crm_mx_items (lead_id, kind, sort_order, id);

CREATE TABLE IF NOT EXISTS crm_mx_submissions (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  item_id BIGINT,
  task_id BIGINT,
  deliverable_code TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  file_name TEXT NOT NULL DEFAULT '',
  file_url TEXT NOT NULL DEFAULT '',
  storage_path TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  mime_type TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  submitted_by TEXT NOT NULL DEFAULT '',
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  review_note TEXT NOT NULL DEFAULT '',
  CONSTRAINT crm_mx_submissions_status_chk CHECK (status IN ('pending', 'approved', 'returned'))
);
CREATE INDEX IF NOT EXISTS idx_crm_mx_submissions_lead ON crm_mx_submissions (lead_id, deliverable_code, version DESC);

CREATE TABLE IF NOT EXISTS crm_mx_exceptions (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  task_id BIGINT,
  item_code TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  current_value TEXT NOT NULL DEFAULT '',
  requested_value TEXT NOT NULL DEFAULT '',
  requested_staff_id BIGINT,
  requested_deadline DATE,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by TEXT NOT NULL DEFAULT '',
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ,
  decision_note TEXT NOT NULL DEFAULT '',
  CONSTRAINT crm_mx_exceptions_kind_chk CHECK (kind IN ('deadline', 'staff')),
  CONSTRAINT crm_mx_exceptions_status_chk CHECK (status IN ('pending', 'approved', 'rejected'))
);
CREATE INDEX IF NOT EXISTS idx_crm_mx_exceptions_lead ON crm_mx_exceptions (lead_id, id DESC);

CREATE TABLE IF NOT EXISTS crm_mx_budget_entries (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  channel TEXT NOT NULL DEFAULT '',
  amount_vnd BIGINT NOT NULL DEFAULT 0,
  spent_on DATE,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_crm_mx_budget_lead ON crm_mx_budget_entries (lead_id, spent_on DESC, id DESC);

CREATE TABLE IF NOT EXISTS crm_mx_kpis (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  source TEXT NOT NULL DEFAULT 'extra',
  mp_index INTEGER,
  group_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  target_num NUMERIC,
  actual_num NUMERIC,
  period TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  locked BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_crm_mx_kpis_lead ON crm_mx_kpis (lead_id, source, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_mx_kpis_mp ON crm_mx_kpis (lead_id, mp_index) WHERE source = 'mp';
