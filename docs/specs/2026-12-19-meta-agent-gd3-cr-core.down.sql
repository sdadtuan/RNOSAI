-- GĐ3 D1 (1/3) down. Run after the workflow and risk-controls downs.
-- Removes only what gd3-d1-cr-core added. Refuses to run while any campaign_write_requests row carries a
-- GĐ3 status, because the old 6-value CHECK could not hold it.

DO $$
DECLARE
  bad bigint;
BEGIN
  IF to_regclass('public.campaign_write_requests') IS NOT NULL THEN
    SELECT COUNT(*) INTO bad FROM campaign_write_requests
    WHERE status NOT IN ('pending_approval', 'approved', 'rejected', 'executed', 'execution_failed', 'withdrawn');
    IF bad > 0 THEN
      RAISE EXCEPTION 'gd3-d1-cr-core down refused: % campaign_write_requests row(s) use a GĐ3 status; map them back first', bad;
    END IF;
  END IF;
END $$;

DROP TABLE IF EXISTS meta_change_verifications;
DROP TABLE IF EXISTS change_request_approvals;
DROP FUNCTION IF EXISTS ptt_meta_cr_approvals_no_change();
DROP TABLE IF EXISTS change_request_items;

DROP INDEX IF EXISTS idx_cwr_gd3_tenant_object;
DROP INDEX IF EXISTS idx_cwr_gd3_tenant_idempotency;

ALTER TABLE campaign_write_requests
    DROP CONSTRAINT IF EXISTS cwr_gd3_parent_cr_fk,
    DROP CONSTRAINT IF EXISTS cwr_gd3_policy_evaluation_fk,
    DROP CONSTRAINT IF EXISTS cwr_gd3_playbook_run_fk,
    DROP CONSTRAINT IF EXISTS cwr_gd3_recommendation_fk,
    DROP CONSTRAINT IF EXISTS cwr_gd3_verification_status_check,
    DROP CONSTRAINT IF EXISTS cwr_gd3_autonomy_level_check,
    DROP CONSTRAINT IF EXISTS cwr_gd3_risk_level_check,
    DROP CONSTRAINT IF EXISTS cwr_gd3_source_check,
    DROP CONSTRAINT IF EXISTS cwr_gd3_object_level_check,
    DROP CONSTRAINT IF EXISTS campaign_write_requests_tenant_id_id_key;

ALTER TABLE campaign_write_requests DROP CONSTRAINT IF EXISTS campaign_write_requests_status_check;
ALTER TABLE campaign_write_requests ADD CONSTRAINT campaign_write_requests_status_check
    CHECK (status IN (
        'pending_approval', 'approved', 'rejected',
        'executed', 'execution_failed', 'withdrawn'
    ));

ALTER TABLE campaign_write_requests
    DROP COLUMN IF EXISTS meta_response,
    DROP COLUMN IF EXISTS verification_status,
    DROP COLUMN IF EXISTS parent_cr_id,
    DROP COLUMN IF EXISTS undo_until,
    DROP COLUMN IF EXISTS expires_at,
    DROP COLUMN IF EXISTS execute_after,
    DROP COLUMN IF EXISTS account_timezone,
    DROP COLUMN IF EXISTS currency,
    DROP COLUMN IF EXISTS diff,
    DROP COLUMN IF EXISTS precondition,
    DROP COLUMN IF EXISTS idempotency_key,
    DROP COLUMN IF EXISTS policy_evaluation_id,
    DROP COLUMN IF EXISTS policy_version,
    DROP COLUMN IF EXISTS autonomy_level,
    DROP COLUMN IF EXISTS risk_level,
    DROP COLUMN IF EXISTS recommendation_id,
    DROP COLUMN IF EXISTS playbook_run_id,
    DROP COLUMN IF EXISTS source,
    DROP COLUMN IF EXISTS action,
    DROP COLUMN IF EXISTS external_object_id,
    DROP COLUMN IF EXISTS object_level;

DELETE FROM schema_migrations WHERE version = 'gd3-d1-cr-core';
