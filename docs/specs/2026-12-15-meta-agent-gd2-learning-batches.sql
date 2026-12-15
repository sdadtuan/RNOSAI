-- C5: simulated change batches. No change-request ids are stored.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_change_batches (
    id                  UUID PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    ad_account_id       TEXT NOT NULL,
    scheduled_at        TIMESTAMPTZ,
    status              TEXT NOT NULL,
    week_key            TEXT NOT NULL,
    recommendation_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
    adset_ids           JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (status IN ('simulated', 'skipped_full'))
);

CREATE INDEX IF NOT EXISTS idx_meta_change_batches_week
    ON meta_change_batches (tenant_id, ad_account_id, week_key);

ALTER TABLE meta_change_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_change_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_change_batches ON meta_change_batches;
CREATE POLICY ptt_meta_tenant_meta_change_batches ON meta_change_batches
    USING (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    )
    WITH CHECK (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    );

INSERT INTO schema_migrations (version, description)
VALUES ('c5-learning-batches', 'simulated meta change batches')
ON CONFLICT (version) DO NOTHING;
