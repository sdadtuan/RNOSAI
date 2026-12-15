-- B15: brand kits and knowledge base. No sample files. RLS by tenant and client.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS brand_kits (
    id                UUID PRIMARY KEY,
    tenant_id         UUID NOT NULL,
    client_id         UUID NOT NULL,
    version           INT NOT NULL DEFAULT 1,
    logo_asset_id     TEXT,
    colors            JSONB NOT NULL DEFAULT '[]'::jsonb,
    fonts             JSONB NOT NULL DEFAULT '[]'::jsonb,
    voice             TEXT NOT NULL DEFAULT '',
    preferred_terms   JSONB NOT NULL DEFAULT '[]'::jsonb,
    banned_terms_ref  TEXT,
    hashtags          JSONB NOT NULL DEFAULT '[]'::jsonb,
    cta_templates     JSONB NOT NULL DEFAULT '[]'::jsonb,
    approved_by       TEXT,
    approved_at       TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kb_sources (
    id            UUID PRIMARY KEY,
    tenant_id     UUID NOT NULL,
    client_id     UUID NOT NULL,
    title         TEXT NOT NULL,
    file_ref      TEXT NOT NULL,
    provided_by   TEXT NOT NULL,
    approved_by   TEXT,
    approved_at   TIMESTAMPTZ,
    valid_from    DATE NOT NULL,
    valid_to      DATE NOT NULL,
    status        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kb_claims (
    id             UUID PRIMARY KEY,
    tenant_id      UUID NOT NULL,
    client_id      UUID NOT NULL,
    kb_source_id   UUID NOT NULL REFERENCES kb_sources (id),
    claim_type     TEXT NOT NULL,
    text           TEXT NOT NULL,
    value_num      NUMERIC,
    unit           TEXT,
    currency       TEXT,
    re_project_id  UUID,
    valid_from     DATE NOT NULL,
    valid_to       DATE NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['brand_kits', 'kb_sources', 'kb_claims']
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
                    AND (
                        COALESCE(current_setting(''app.client_id'', true), '''') = ''''
                        OR client_id::text = current_setting(''app.client_id'', true)
                    )
                )
            ) WITH CHECK (
                current_setting(''app.meta_tenant_rls'', true) IS DISTINCT FROM ''on''
                OR (
                    COALESCE(current_setting(''app.tenant_id'', true), '''') <> ''''
                    AND tenant_id::text = current_setting(''app.tenant_id'', true)
                    AND (
                        COALESCE(current_setting(''app.client_id'', true), '''') = ''''
                        OR client_id::text = current_setting(''app.client_id'', true)
                    )
                )
            )',
            table_name,
            table_name
        );
    END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('b15-brand-kb', 'brand kits and knowledge base')
ON CONFLICT (version) DO NOTHING;
