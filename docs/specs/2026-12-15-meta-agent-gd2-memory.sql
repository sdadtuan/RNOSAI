-- C13: client memory and rank features. No PII columns. No embeddings.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_client_memory (
    id               UUID PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    client_id        UUID NOT NULL,
    kind             TEXT NOT NULL,
    source           TEXT NOT NULL,
    source_ref       TEXT NOT NULL,
    version          INT NOT NULL,
    created_by       TEXT NOT NULL,
    retention_until  TIMESTAMPTZ,
    payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (kind IN ('goal', 'banned_term_ref', 'seasonality_ref', 'experiment_ref', 'decision')),
    CHECK (source IN ('human', 'system'))
);

CREATE TABLE IF NOT EXISTS meta_recommendation_rank_features (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    client_id   UUID NOT NULL,
    rec_type    TEXT NOT NULL,
    features    JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, client_id, rec_type),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_meta_client_memory_client
    ON meta_client_memory (tenant_id, client_id, kind, created_at DESC);

ALTER TABLE meta_client_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_client_memory FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_client_memory ON meta_client_memory;
CREATE POLICY ptt_meta_tenant_meta_client_memory ON meta_client_memory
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

ALTER TABLE meta_recommendation_rank_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_recommendation_rank_features FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_recommendation_rank_features ON meta_recommendation_rank_features;
CREATE POLICY ptt_meta_tenant_meta_recommendation_rank_features ON meta_recommendation_rank_features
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
VALUES ('c13-memory', 'client memory and rank features without PII')
ON CONFLICT (version) DO NOTHING;
