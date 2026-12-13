-- SEO agent batch 4. Additive. Apply after deploy/sql/seo-agent-batch3.sql.
-- Proposal, alert, and report items. Does not rewrite existing item rows.

BEGIN;

CREATE SEQUENCE IF NOT EXISTS seo_agent_ref_seq;

ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'proposal';
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS external_ref TEXT;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS run_id TEXT;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS execution_id UUID;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS parent_item_id UUID;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS report_id UUID;
ALTER TABLE seo_agent_items ADD COLUMN IF NOT EXISTS expiring_notified_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'seo_agent_items_parent_item_id_fkey'
  ) THEN
    ALTER TABLE seo_agent_items
      ADD CONSTRAINT seo_agent_items_parent_item_id_fkey
      FOREIGN KEY (parent_item_id) REFERENCES seo_agent_items (id) ON DELETE SET NULL;
  END IF;
END $$;

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
   WHERE rel.relname = 'seo_agent_items'
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%status%'
     AND pg_get_constraintdef(con.oid) NOT ILIKE '%kind%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE seo_agent_items DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'seo_agent_items_status_check'
  ) THEN
    ALTER TABLE seo_agent_items
      ADD CONSTRAINT seo_agent_items_status_check
      CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'open'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'seo_agent_items_kind_check'
  ) THEN
    ALTER TABLE seo_agent_items
      ADD CONSTRAINT seo_agent_items_kind_check
      CHECK (kind IN ('proposal', 'alert', 'report'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'seo_agent_items_severity_check'
  ) THEN
    ALTER TABLE seo_agent_items
      ADD CONSTRAINT seo_agent_items_severity_check
      CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_items_ref
  ON seo_agent_items (external_ref) WHERE external_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_items_approval
  ON seo_agent_items (approval_id) WHERE approval_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_seo_agent_items_kind_status
  ON seo_agent_items (kind, status, created_at DESC);

ALTER TABLE seo_agent_item_events ADD COLUMN IF NOT EXISTS actor_user_id TEXT;
ALTER TABLE seo_agent_item_events ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE seo_agent_content_briefs ADD COLUMN IF NOT EXISTS item_id UUID;
ALTER TABLE seo_agent_schema_proposals ADD COLUMN IF NOT EXISTS item_id UUID;
ALTER TABLE seo_agent_internal_link_suggestions ADD COLUMN IF NOT EXISTS item_id UUID;

ALTER TABLE automation_cost_ledger ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'final';
ALTER TABLE automation_cost_ledger ADD COLUMN IF NOT EXISTS reserved_usd NUMERIC(12, 5);

-- Alerts do not expire. Existing proposal rows keep the timestamp they already have.
ALTER TABLE seo_agent_items ALTER COLUMN expires_at DROP NOT NULL;

COMMIT;
