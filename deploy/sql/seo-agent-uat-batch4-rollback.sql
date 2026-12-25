-- Rollback SEO UAT batch 4 columns/tables. Does not delete content, versions, or approval history rows.

ALTER TABLE seo_agent_item_events DROP COLUMN IF EXISTS version_ref;
ALTER TABLE seo_agent_item_events DROP COLUMN IF EXISTS backup_approver;
ALTER TABLE seo_agent_item_events DROP COLUMN IF EXISTS actor_role;

ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS escalation_reason;
ALTER TABLE seo_agent_items DROP COLUMN IF EXISTS escalation_required;

DROP INDEX IF EXISTS seo_aeo.idx_seo_approval_backups_customer;
DROP TABLE IF EXISTS seo_aeo.seo_approval_backups;

ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS escalation_reason;
ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS escalation_required;
ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS needs_reapproval;
ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS approved_version_number;
ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS approved_version_id;

ALTER TABLE seo_aeo.seo_content_approvals DROP COLUMN IF EXISTS version_number;
ALTER TABLE seo_aeo.seo_content_approvals DROP COLUMN IF EXISTS version_id;
