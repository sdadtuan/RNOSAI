-- C1: recommendation rows and feedback. No campaign write table.
-- tenant_id is required. RLS is forced. client_id is text so a fixture id is not a real customer uuid.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_recommendations (
    id                 UUID PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    client_id          TEXT NOT NULL,
    ad_account_id      TEXT NOT NULL,
    type               TEXT NOT NULL,
    object_id          TEXT NOT NULL,
    action             JSONB NOT NULL,
    reason             TEXT NOT NULL,
    evidence           JSONB NOT NULL,
    expected_impact    JSONB NOT NULL,
    confidence         TEXT NOT NULL,
    measurement_method TEXT NOT NULL,
    risk_level         TEXT NOT NULL,
    playbook_code      TEXT NOT NULL,
    status             TEXT NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    idempotency_key    TEXT NOT NULL,
    data_fingerprint   TEXT NOT NULL,
    weak_label         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS meta_recommendation_feedback (
    id                 UUID PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    recommendation_id  UUID NOT NULL,
    decision           TEXT NOT NULL,
    reason_code        TEXT,
    comment            TEXT,
    decided_by         TEXT NOT NULL,
    manual_task        JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (decision <> 'reject' OR (reason_code IS NOT NULL AND length(btrim(reason_code)) > 0))
);

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['meta_recommendations', 'meta_recommendation_feedback']
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('DROP POLICY IF EXISTS ptt_meta_tenant_%I ON %I', table_name, table_name);
        EXECUTE format(
            'CREATE POLICY ptt_meta_tenant_%I ON %I USING (
                current_setting(''app.meta_tenant_rls'', true) IS DISTINCT FROM ''on''
                OR (
                    COALESCE(current_setting(''app.tenant_id'', true), '''') <> ''''
                    AND tenant_id::text = current_setting(''app.tenant_id'', true)
                )
            ) WITH CHECK (
                current_setting(''app.meta_tenant_rls'', true) IS DISTINCT FROM ''on''
                OR (
                    COALESCE(current_setting(''app.tenant_id'', true), '''') <> ''''
                    AND tenant_id::text = current_setting(''app.tenant_id'', true)
                )
            )',
            table_name,
            table_name
        );
    END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('c1-recommendations', 'meta recommendations and feedback')
ON CONFLICT (version) DO NOTHING;
