-- SEO UAT batch 4 (S5-28 / S5-29 / S5-04): version-bound approval, audit, escalation, backup approver.
-- Idempotent. Apply only after deploy is approved. Does not drop content rows.

ALTER TABLE seo_aeo.seo_content_approvals
  ADD COLUMN IF NOT EXISTS version_id INTEGER;

ALTER TABLE seo_aeo.seo_content_approvals
  ADD COLUMN IF NOT EXISTS version_number INTEGER;

ALTER TABLE seo_aeo.seo_content
  ADD COLUMN IF NOT EXISTS approved_version_id INTEGER;

ALTER TABLE seo_aeo.seo_content
  ADD COLUMN IF NOT EXISTS approved_version_number INTEGER;

ALTER TABLE seo_aeo.seo_content
  ADD COLUMN IF NOT EXISTS needs_reapproval BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE seo_aeo.seo_content
  ADD COLUMN IF NOT EXISTS escalation_required BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE seo_aeo.seo_content
  ADD COLUMN IF NOT EXISTS escalation_reason TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS seo_aeo.seo_approval_backups (
  id               SERIAL PRIMARY KEY,
  customer_id      INTEGER,
  backup_staff_id  TEXT NOT NULL DEFAULT '',
  backup_email     TEXT NOT NULL DEFAULT '',
  backup_name      TEXT NOT NULL DEFAULT '',
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_by       TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seo_approval_backups_customer
  ON seo_aeo.seo_approval_backups (customer_id, active);

ALTER TABLE seo_agent_items
  ADD COLUMN IF NOT EXISTS escalation_required BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE seo_agent_items
  ADD COLUMN IF NOT EXISTS escalation_reason TEXT NOT NULL DEFAULT '';

ALTER TABLE seo_agent_item_events
  ADD COLUMN IF NOT EXISTS actor_role TEXT NOT NULL DEFAULT '';

ALTER TABLE seo_agent_item_events
  ADD COLUMN IF NOT EXISTS backup_approver BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE seo_agent_item_events
  ADD COLUMN IF NOT EXISTS version_ref TEXT NOT NULL DEFAULT '';
