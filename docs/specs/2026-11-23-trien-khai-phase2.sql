-- Phase 2 — Flow B (Marketing Leader RR + CEO assign). Idempotent, LOCAL only.

ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS ceo_assigned_by BIGINT REFERENCES crm_staff (id);
ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS ceo_assigned_at TIMESTAMPTZ;
ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS rr_started_at TIMESTAMPTZ;
ALTER TABLE crm_impl_projects ADD COLUMN IF NOT EXISTS current_invite_id BIGINT;

CREATE TABLE IF NOT EXISTS crm_impl_project_invites (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects (id) ON DELETE CASCADE,
  staff_id BIGINT NOT NULL REFERENCES crm_staff (id),
  round_order INT NOT NULL,
  status TEXT NOT NULL,
  invited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT crm_impl_project_invites_status_chk
    CHECK (status IN ('pending', 'accepted', 'expired', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS crm_impl_project_invites_project_idx
  ON crm_impl_project_invites (project_id, round_order);

CREATE UNIQUE INDEX IF NOT EXISTS crm_impl_project_invites_one_pending_per_project
  ON crm_impl_project_invites (project_id)
  WHERE status = 'pending';