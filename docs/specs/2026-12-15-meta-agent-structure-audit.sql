-- B10 up: read-only entity snapshots, audit findings, health scores.
-- Nothing here writes to Meta. Does not change the B4 audit log.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_entities (
    id                          UUID PRIMARY KEY,
    tenant_id                   UUID NOT NULL,
    external_id                 TEXT NOT NULL,
    entity_type                 TEXT NOT NULL,
    learning_status             TEXT NOT NULL DEFAULT 'UNKNOWN',
    learning_conversions        INT,
    last_significant_edit_at    TIMESTAMPTZ,
    cooldown_until              TIMESTAMPTZ,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_entity_snapshots (
    id                  UUID PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    external_id         TEXT NOT NULL,
    learning_status     TEXT NOT NULL DEFAULT 'UNKNOWN',
    body                JSONB NOT NULL DEFAULT '{}'::jsonb,
    captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_audit_findings (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    code        TEXT NOT NULL,
    severity    TEXT NOT NULL,
    object_id   TEXT NOT NULL,
    evidence    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_health_scores (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    score       NUMERIC NOT NULL,
    by_group    JSONB NOT NULL DEFAULT '{}'::jsonb,
    rank_label  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['meta_entities', 'meta_entity_snapshots', 'meta_audit_findings', 'meta_health_scores']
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
VALUES ('b10-struct', 'read-only entities and audit findings')
ON CONFLICT (version) DO NOTHING;
