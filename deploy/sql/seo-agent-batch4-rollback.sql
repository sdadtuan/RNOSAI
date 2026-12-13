BEGIN;

ALTER TABLE automation_cost_ledger DROP COLUMN IF EXISTS reserved_usd;
ALTER TABLE automation_cost_ledger DROP COLUMN IF EXISTS state;

ALTER TABLE seo_agent_internal_link_suggestions DROP COLUMN IF EXISTS item_id;
ALTER TABLE seo_agent_schema_proposals DROP COLUMN IF EXISTS item_id;
ALTER TABLE seo_agent_content_briefs DROP COLUMN IF EXISTS item_id;

ALTER TABLE seo_agent_item_events DROP COLUMN IF EXISTS payload;
ALTER TABLE seo_agent_item_events DROP COLUMN IF EXISTS actor_user_id;

DROP INDEX IF EXISTS idx_seo_agent_items_kind_status;
DROP INDEX IF EXISTS uq_seo_agent_items_approval;
DROP INDEX IF EXISTS uq_seo_agent_items_ref;

ALTER TABLE seo_agent_items DROP CONSTRAINT IF EXISTS seo_agent_items_severity_check;
ALTER TABLE seo_agent_items DROP CONSTRAINT IF EXISTS seo_agent_items_kind_check;
ALTER TABLE seo_agent_items DROP CONSTRAINT IF EXISTS seo_agent_items_status_check;
ALTER TABLE seo_agent_items DROP CONSTRAINT IF EXISTS seo_agent_items_parent_item_id_fkey;

ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS expiring_notified_at;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS report_id;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS parent_item_id;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS execution_id;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS run_id;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS summary;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS external_ref;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS kind;

-- Keep 'open'. Alerts already stored with that status must not fail this rollback.
ALTER TABLE seo_agent_items
  ADD CONSTRAINT seo_agent_items_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'open')) NOT VALID;

DROP SEQUENCE IF EXISTS seo_agent_ref_seq;

COMMIT;
