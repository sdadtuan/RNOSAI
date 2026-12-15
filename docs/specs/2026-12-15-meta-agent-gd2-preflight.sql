-- C8: pre-flight results and an empty term dictionary. No seeded terms.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_preflight_dictionaries (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    client_id   UUID NOT NULL,
    industry    TEXT,
    language    TEXT,
    term        TEXT NOT NULL,
    severity    TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (severity IN ('WARN', 'BLOCK'))
);

CREATE TABLE IF NOT EXISTS meta_preflight_checks (
    id               UUID PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    client_id        UUID NOT NULL,
    object_ref       TEXT NOT NULL,
    ruleset_version  TEXT NOT NULL,
    verdict          TEXT NOT NULL,
    results          JSONB NOT NULL,
    checked_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (verdict IN ('PASS', 'WARN', 'BLOCK'))
);

CREATE INDEX IF NOT EXISTS idx_meta_preflight_checks_object
    ON meta_preflight_checks (tenant_id, client_id, object_ref, checked_at DESC);

ALTER TABLE meta_preflight_dictionaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_preflight_dictionaries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_preflight_dictionaries ON meta_preflight_dictionaries;
CREATE POLICY ptt_meta_tenant_meta_preflight_dictionaries ON meta_preflight_dictionaries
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

ALTER TABLE meta_preflight_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_preflight_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_preflight_checks ON meta_preflight_checks;
CREATE POLICY ptt_meta_tenant_meta_preflight_checks ON meta_preflight_checks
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
VALUES ('c8-preflight', 'empty preflight dictionary and check results')
ON CONFLICT (version) DO NOTHING;
