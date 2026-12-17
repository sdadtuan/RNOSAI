-- t498: scheduled start/due on implementation tasks.
-- deadline DATE stays. When a due datetime is written, the app also stores
-- deadline = the Asia/Saigon calendar date of scheduled_due_at.
-- due_overridden: leader hạn is kept; queue placement does not replace it.
-- Plan rows may store an optional hour (deadline_at) while the editor is still a draft / CR.
-- Null scheduled_* on open tasks are filled by the API backfill, not by this script.
-- 0 planned hours is a zero-duration slot (due = start) and does not block the next task.

ALTER TABLE crm_impl_tasks
  ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ;

ALTER TABLE crm_impl_tasks
  ADD COLUMN IF NOT EXISTS scheduled_due_at TIMESTAMPTZ;

ALTER TABLE crm_impl_tasks
  ADD COLUMN IF NOT EXISTS due_overridden BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE crm_impl_plan_rows
  ADD COLUMN IF NOT EXISTS deadline_at TIMESTAMPTZ;

ALTER TABLE crm_impl_plan_rows
  ADD COLUMN IF NOT EXISTS due_locked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS crm_impl_tasks_assignee_schedule_idx
  ON crm_impl_tasks (assignee_staff_id, scheduled_start_at)
  WHERE status IN ('CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA');
