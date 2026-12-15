-- B11 up: read-only account health snapshots and manual onboarding checklist.
-- Card numbers and funding display text are not columns.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_account_health_snapshots (
    id                  UUID PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    ad_account_id       TEXT NOT NULL,
    account_status      TEXT NOT NULL,
    disable_reason      TEXT NOT NULL,
    spend_cap           NUMERIC,
    amount_spent        NUMERIC,
    balance             NUMERIC,
    age                 INT,
    is_prepay           BOOLEAN,
    funding_ok          BOOLEAN,
    method_type         TEXT,
    rejected_ads_7d     INT NOT NULL DEFAULT 0,
    rejected_ads_30d    INT NOT NULL DEFAULT 0,
    captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_onboarding_checklist (
    id            UUID PRIMARY KEY,
    tenant_id     UUID NOT NULL,
    item          TEXT NOT NULL,
    value         JSONB NOT NULL DEFAULT '{}'::jsonb,
    actor_id      TEXT NOT NULL,
    confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['meta_account_health_snapshots', 'meta_onboarding_checklist']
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
VALUES ('b11-health', 'read-only account health and onboarding checklist')
ON CONFLICT (version) DO NOTHING;
