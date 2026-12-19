-- GĐ3 D1 (1/3): ChangeRequest core. Spec v2.6 sections 3.8, 5.2, 5.3.
--
-- Extends campaign_write_requests (the existing approval queue) without touching existing rows: every new
-- column is nullable, the default status stays 'pending_approval', the change_type CHECK is not narrowed,
-- and the B3 RLS policy of campaign_write_requests is left as it is.
--
-- Status: the CHECK accepts the 6 old values and the spec 3.8 states. Old rows keep their old value; no
-- data is migrated. Spec mapping (for D2 code, not applied here):
--   pending_approval -> PENDING_APPROVAL, approved -> APPROVED, rejected -> REJECTED,
--   executed -> SUCCESS, execution_failed -> FAILED, withdrawn -> CANCELLED.
--
-- New tables use strict tenant RLS like meta_studio_items (C24): no app.meta_tenant_rls switch, only rows of
-- app.tenant_id (set with SET LOCAL) are visible or writable, FORCE applies the policy to the owner too.
-- No code reads these tables in D1; PTT_META_AGENT_CR_CORE_ENABLED stays OFF.
-- Requires: B3 tenant migrations (tenants, campaign_write_requests.tenant_id), C1 meta_recommendations,
-- C4 meta_policy_evaluations, C10 meta_playbook_runs.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
DECLARE
  needed text;
BEGIN
  FOREACH needed IN ARRAY ARRAY['tenants', 'campaign_write_requests', 'meta_recommendations',
                                'meta_policy_evaluations', 'meta_playbook_runs']
  LOOP
    IF to_regclass('public.' || needed) IS NULL THEN
      RAISE EXCEPTION 'gd3-d1-cr-core needs table % (apply the GĐ1/GĐ2 migrations first)', needed;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'campaign_write_requests'
      AND column_name = 'tenant_id' AND data_type = 'uuid'
  ) THEN
    RAISE EXCEPTION 'gd3-d1-cr-core needs campaign_write_requests.tenant_id UUID (B3 tenant migration)';
  END IF;
END $$;

-- 1. campaign_write_requests: spec 5.2 columns, all nullable.
ALTER TABLE campaign_write_requests
    ADD COLUMN IF NOT EXISTS object_level         VARCHAR(16),
    ADD COLUMN IF NOT EXISTS external_object_id   VARCHAR(128),
    ADD COLUMN IF NOT EXISTS action               VARCHAR(64),
    ADD COLUMN IF NOT EXISTS source               VARCHAR(16),
    ADD COLUMN IF NOT EXISTS playbook_run_id      UUID,
    ADD COLUMN IF NOT EXISTS recommendation_id    UUID,
    ADD COLUMN IF NOT EXISTS risk_level           VARCHAR(2),
    ADD COLUMN IF NOT EXISTS autonomy_level       VARCHAR(2),
    ADD COLUMN IF NOT EXISTS policy_version       INTEGER,
    ADD COLUMN IF NOT EXISTS policy_evaluation_id UUID,
    ADD COLUMN IF NOT EXISTS idempotency_key      VARCHAR(255),
    ADD COLUMN IF NOT EXISTS precondition         JSONB,
    ADD COLUMN IF NOT EXISTS diff                 JSONB,
    ADD COLUMN IF NOT EXISTS currency             VARCHAR(3),
    ADD COLUMN IF NOT EXISTS account_timezone     VARCHAR(64),
    ADD COLUMN IF NOT EXISTS execute_after        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS expires_at           TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS undo_until           TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS parent_cr_id         UUID,
    ADD COLUMN IF NOT EXISTS verification_status  VARCHAR(16),
    ADD COLUMN IF NOT EXISTS meta_response        JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_write_requests_tenant_id_id_key'
                 AND conrelid = 'campaign_write_requests'::regclass) THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT campaign_write_requests_tenant_id_id_key UNIQUE (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_object_level_check') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_object_level_check
      CHECK (object_level IS NULL OR object_level IN ('campaign', 'adset', 'ad', 'audience', 'account'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_source_check') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_source_check
      CHECK (source IS NULL OR source IN ('human', 'agent', 'playbook', 'rollback'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_risk_level_check') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_risk_level_check
      CHECK (risk_level IS NULL OR risk_level IN ('R0', 'R1', 'R2', 'R3', 'R4'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_autonomy_level_check') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_autonomy_level_check
      CHECK (autonomy_level IS NULL OR autonomy_level IN ('L0', 'L1', 'L2', 'L3'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_verification_status_check') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_verification_status_check
      CHECK (verification_status IS NULL OR verification_status IN ('pending', 'verified', 'degraded', 'rolled_back'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_recommendation_fk') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_recommendation_fk
      FOREIGN KEY (tenant_id, recommendation_id) REFERENCES meta_recommendations (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_playbook_run_fk') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_playbook_run_fk
      FOREIGN KEY (tenant_id, playbook_run_id) REFERENCES meta_playbook_runs (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_policy_evaluation_fk') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_policy_evaluation_fk
      FOREIGN KEY (tenant_id, policy_evaluation_id) REFERENCES meta_policy_evaluations (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cwr_gd3_parent_cr_fk') THEN
    ALTER TABLE campaign_write_requests ADD CONSTRAINT cwr_gd3_parent_cr_fk
      FOREIGN KEY (tenant_id, parent_cr_id) REFERENCES campaign_write_requests (tenant_id, id);
  END IF;
END $$;

-- Status: 6 old values plus spec 3.8. Replaces the inline CHECK of the v5 migration under the same name.
ALTER TABLE campaign_write_requests DROP CONSTRAINT IF EXISTS campaign_write_requests_status_check;
ALTER TABLE campaign_write_requests ADD CONSTRAINT campaign_write_requests_status_check
    CHECK (status IN (
        'pending_approval', 'approved', 'rejected', 'executed', 'execution_failed', 'withdrawn',
        'DRAFT', 'POLICY_CHECK', 'REJECTED_BY_POLICY', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED',
        'EXPIRED', 'CANCELLED', 'SCHEDULED', 'ON_HOLD', 'QUEUED', 'EXECUTING', 'SUCCESS', 'PARTIAL',
        'FAILED', 'MONITORING', 'VERIFIED', 'ROLLED_BACK'
    ));

-- Unique per tenant (proposal: spec says UNIQUE; per tenant so two tenants never collide).
CREATE UNIQUE INDEX IF NOT EXISTS idx_cwr_gd3_tenant_idempotency
    ON campaign_write_requests (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
-- Plain index only: "one running CR per object" is enforced by D2 logic, old rows may share a campaign.
CREATE INDEX IF NOT EXISTS idx_cwr_gd3_tenant_object
    ON campaign_write_requests (tenant_id, object_level, external_object_id);

-- 2. change_request_items: sub-items of a grouped CR.
CREATE TABLE IF NOT EXISTS change_request_items (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   UUID NOT NULL REFERENCES tenants (id),
    cr_id       UUID NOT NULL,
    object_id   VARCHAR(128) NOT NULL,
    old_value   JSONB,
    new_value   JSONB,
    status      VARCHAR(32) NOT NULL DEFAULT 'pending',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, cr_id) REFERENCES campaign_write_requests (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_change_request_items_cr ON change_request_items (tenant_id, cr_id);

-- 3. change_request_approvals: one row per decision, append-only (proposal).
CREATE TABLE IF NOT EXISTS change_request_approvals (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    UUID NOT NULL REFERENCES tenants (id),
    cr_id        UUID NOT NULL,
    approver_id  TEXT NOT NULL,
    role         VARCHAR(64) NOT NULL,
    decision     VARCHAR(16) NOT NULL,
    comment      TEXT,
    decided_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    -- proposal: one person signs a CR once, so R4 needs two different approvers (D6)
    UNIQUE (tenant_id, cr_id, approver_id),
    -- proposal
    CHECK (decision IN ('approve', 'reject')),
    FOREIGN KEY (tenant_id, cr_id) REFERENCES campaign_write_requests (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_change_request_approvals_cr ON change_request_approvals (tenant_id, cr_id);

CREATE OR REPLACE FUNCTION ptt_meta_cr_approvals_no_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'change_request_approvals_append_only';
END;
$$;

DROP TRIGGER IF EXISTS ptt_meta_cr_approvals_block ON change_request_approvals;
CREATE TRIGGER ptt_meta_cr_approvals_block
    BEFORE UPDATE OR DELETE ON change_request_approvals
    FOR EACH ROW
    EXECUTE PROCEDURE ptt_meta_cr_approvals_no_change();

-- 4. meta_change_verifications: post-change checkpoints.
CREATE TABLE IF NOT EXISTS meta_change_verifications (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID NOT NULL REFERENCES tenants (id),
    cr_id             UUID NOT NULL,
    checkpoint_hours  INTEGER NOT NULL CHECK (checkpoint_hours > 0),
    metrics_before    JSONB,
    metrics_after     JSONB,
    verdict           VARCHAR(32),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, cr_id, checkpoint_hours),
    FOREIGN KEY (tenant_id, cr_id) REFERENCES campaign_write_requests (tenant_id, id)
);

-- Strict tenant RLS on the three new tables.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['change_request_items', 'change_request_approvals', 'meta_change_verifications']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      || 'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      'ptt_meta_tenant_' || tbl, tbl
    );
  END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('gd3-d1-cr-core', 'GĐ3 ChangeRequest columns on campaign_write_requests, CR items, approvals, verifications')
ON CONFLICT (version) DO NOTHING;
