-- Phase 4 — Flow D task execution (idempotent)

ALTER TABLE crm_impl_projects
  ADD COLUMN IF NOT EXISTS tasks_activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS activation_due_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS crm_impl_tasks (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects(id) ON DELETE CASCADE,
  plan_version_id BIGINT NOT NULL REFERENCES crm_impl_plan_versions(id),
  plan_row_id BIGINT REFERENCES crm_impl_plan_rows(id),
  source_key TEXT NOT NULL,
  group_code TEXT,
  item_code TEXT,
  title TEXT NOT NULL,
  qty NUMERIC(10, 2) NOT NULL DEFAULT 1,
  role_id TEXT,
  assignee_staff_id BIGINT REFERENCES crm_staff(id),
  deadline DATE,
  planned_hours NUMERIC(10, 2),
  acceptance_criteria TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'CHO_NHAN',
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_by BIGINT REFERENCES crm_staff(id),
  accept_due_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  actual_hours NUMERIC(10, 2) NOT NULL DEFAULT 0,
  blocker TEXT,
  completed_at TIMESTAMPTZ,
  accept_overdue_warned_at TIMESTAMPTZ,
  kpi_first_submit_on_time BOOLEAN,
  kpi_first_review_pass BOOLEAN,
  kpi_accepted_on_time BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS crm_impl_tasks_project_status_idx ON crm_impl_tasks (project_id, status);
CREATE INDEX IF NOT EXISTS crm_impl_tasks_assignee_status_idx ON crm_impl_tasks (assignee_staff_id, status);

CREATE TABLE IF NOT EXISTS crm_impl_task_logs (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES crm_impl_tasks(id) ON DELETE CASCADE,
  staff_id BIGINT REFERENCES crm_staff(id),
  log_type TEXT NOT NULL,
  hours NUMERIC(10, 2),
  note TEXT,
  url TEXT,
  file_name TEXT,
  file_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS crm_impl_task_logs_task_id_idx ON crm_impl_task_logs (task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS crm_impl_task_submissions (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES crm_impl_tasks(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  submitted_by BIGINT REFERENCES crm_staff(id),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  evidence_note TEXT,
  evidence_links JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  review_due_at TIMESTAMPTZ,
  review_status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by BIGINT REFERENCES crm_staff(id),
  reviewed_at TIMESTAMPTZ,
  return_reason TEXT,
  review_overdue_warned_at TIMESTAMPTZ,
  UNIQUE (task_id, version_no)
);

CREATE INDEX IF NOT EXISTS crm_impl_task_submissions_task_idx ON crm_impl_task_submissions (task_id, version_no DESC);
CREATE INDEX IF NOT EXISTS crm_impl_task_submissions_pending_idx ON crm_impl_task_submissions (review_status) WHERE review_status = 'pending';