-- C14: role run log. Verifier rows use the same columns as the digest table.
-- Inputs stored here must already be masked. No model names are seeded.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_verifier_results (
    id          UUID PRIMARY KEY,
    tenant_id   UUID,
    report_kind TEXT NOT NULL,
    ok          BOOLEAN NOT NULL,
    mismatches  JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE meta_verifier_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_verifier_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_verifier_results ON meta_verifier_results;
CREATE POLICY ptt_meta_tenant_meta_verifier_results ON meta_verifier_results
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

CREATE TABLE IF NOT EXISTS meta_agent_role_runs (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    client_id   UUID NOT NULL,
    role_name   TEXT NOT NULL,
    verdict     TEXT NOT NULL,
    masked_note TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

ALTER TABLE meta_agent_role_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_agent_role_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_agent_role_runs ON meta_agent_role_runs;
CREATE POLICY ptt_meta_tenant_meta_agent_role_runs ON meta_agent_role_runs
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
VALUES ('c14-roles', 'role run log; verifier stays on the digest table')
ON CONFLICT (version) DO NOTHING;
