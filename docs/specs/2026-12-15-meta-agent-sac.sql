-- B16: client SAC declaration and the restricted-country policy.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_client_context (
    id                   UUID PRIMARY KEY,
    tenant_id            UUID NOT NULL,
    client_id            UUID NOT NULL,
    sac_categories       JSONB NOT NULL DEFAULT '[]'::jsonb,
    advertiser_country   TEXT,
    declared_by          TEXT NOT NULL,
    approved_by          TEXT,
    status               TEXT NOT NULL DEFAULT 'nháp',
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sac_country_policy (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    countries    JSONB NOT NULL,
    source       TEXT NOT NULL,
    checked_on   DATE NOT NULL,
    version      TEXT NOT NULL,
    updated_by   TEXT NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE meta_client_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_client_context FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_client_context ON meta_client_context;
CREATE POLICY ptt_meta_tenant_meta_client_context ON meta_client_context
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
VALUES ('b16-sac', 'client SAC context and country policy')
ON CONFLICT (version) DO NOTHING;
