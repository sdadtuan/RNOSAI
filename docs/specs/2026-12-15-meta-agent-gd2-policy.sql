-- C4: policy documents and simulated evaluations. No change-request table.
-- recommendation_id is nullable. stage includes simulate.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_policies (
    id           UUID PRIMARY KEY,
    tenant_id    UUID NOT NULL,
    scope        TEXT NOT NULL,
    scope_id     TEXT,
    version      INTEGER NOT NULL,
    document     JSONB NOT NULL,
    approved_by  JSONB,
    active       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (scope IN ('platform', 'tenant', 'client', 'account', 'playbook'))
);

CREATE TABLE IF NOT EXISTS meta_policy_evaluations (
    id                 UUID PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    recommendation_id  UUID,
    cr_id              UUID,
    decision           TEXT NOT NULL,
    risk_level         TEXT,
    checks             JSONB NOT NULL,
    explanation        TEXT NOT NULL,
    stage              TEXT NOT NULL,
    evaluated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (stage IN ('create', 'approve', 'pre_execute', 'simulate')),
    CONSTRAINT meta_policy_evaluations_rec_fk
        FOREIGN KEY (tenant_id, recommendation_id)
        REFERENCES meta_recommendations (tenant_id, id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_meta_policy_evaluations_rec
    ON meta_policy_evaluations (tenant_id, recommendation_id);

ALTER TABLE meta_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_policies ON meta_policies;
CREATE POLICY ptt_meta_tenant_meta_policies ON meta_policies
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

ALTER TABLE meta_policy_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_policy_evaluations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_policy_evaluations ON meta_policy_evaluations;
CREATE POLICY ptt_meta_tenant_meta_policy_evaluations ON meta_policy_evaluations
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
VALUES ('c4-policy', 'meta policies and simulated evaluations')
ON CONFLICT (version) DO NOTHING;
