-- C11: daily trust score rows. The composite score stays null until weights exist.
-- Nothing here raises an autonomy level or writes to Meta.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_trust_scores (
    id                      UUID PRIMARY KEY,
    tenant_id               UUID NOT NULL,
    client_id               UUID NOT NULL,
    ad_account_id           TEXT NOT NULL,
    action_type             TEXT NOT NULL,
    score_date              DATE NOT NULL,
    acceptance_rate         NUMERIC,
    improve_72h_rate        NUMERIC,
    rollback_rate           NUMERIC,
    n_acceptance            INT NOT NULL,
    n_improvement           INT NOT NULL,
    n_rollback              INT NOT NULL,
    n_decisions             INT NOT NULL,
    shadow_agreement_rate   NUMERIC,
    n_shadow                INT NOT NULL,
    n_shadow_no_action      INT NOT NULL,
    score                   NUMERIC,
    weak_indicator          BOOLEAN NOT NULL,
    eligible                BOOLEAN NOT NULL,
    reason                  TEXT NOT NULL,
    cb11_marked             BOOLEAN NOT NULL,
    cb11_reason             TEXT NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, ad_account_id, action_type, score_date),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_meta_trust_scores_client
    ON meta_trust_scores (tenant_id, client_id, score_date DESC);

ALTER TABLE meta_trust_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_trust_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_trust_scores ON meta_trust_scores;
CREATE POLICY ptt_meta_tenant_meta_trust_scores ON meta_trust_scores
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
VALUES ('c11-trust', 'trust score rows, evaluation only')
ON CONFLICT (version) DO NOTHING;
