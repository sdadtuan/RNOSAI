-- C10: per-client preflight config. No seeded domains, locations, or industries.
-- AM inserts status 'nháp'. An Approver sets 'đã duyệt'. Unapproved rows are not trusted.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_client_preflight_config (
    id                  UUID PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    client_id           UUID NOT NULL,
    industry            TEXT,
    allowed_domains     JSONB,
    allowed_locations   JSONB,
    declared_by         TEXT NOT NULL,
    approved_by         TEXT,
    status              TEXT NOT NULL DEFAULT 'nháp',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (status IN ('nháp', 'đã duyệt'))
);

CREATE INDEX IF NOT EXISTS idx_meta_client_preflight_config_client
    ON meta_client_preflight_config (tenant_id, client_id, created_at DESC);

ALTER TABLE meta_client_preflight_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_client_preflight_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_client_preflight_config ON meta_client_preflight_config;
CREATE POLICY ptt_meta_tenant_meta_client_preflight_config ON meta_client_preflight_config
    USING (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
            AND (
                COALESCE(current_setting('app.client_id', true), '') = ''
                OR client_id::text = current_setting('app.client_id', true)
            )
        )
    )
    WITH CHECK (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
            AND (
                COALESCE(current_setting('app.client_id', true), '') = ''
                OR client_id::text = current_setting('app.client_id', true)
            )
        )
    );

INSERT INTO schema_migrations (version, description)
VALUES ('c10-client-preflight', 'nullable per-client industry, domains, and locations')
ON CONFLICT (version) DO NOTHING;
