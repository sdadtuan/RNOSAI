-- C10: agent runs, playbook runs, and shadow actions. No change requests.
-- cr_ids stays an empty list in GĐ2. A live decision of ALLOW_AUTO is rejected.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_agent_runs (
    id                UUID PRIMARY KEY,
    tenant_id         UUID NOT NULL,
    client_id         UUID NOT NULL,
    ad_account_id     TEXT NOT NULL,
    playbook_code     TEXT NOT NULL,
    workflow_id       TEXT NOT NULL,
    status            TEXT NOT NULL,
    started_at        TIMESTAMPTZ NOT NULL,
    finished_at       TIMESTAMPTZ,
    error             TEXT,
    decision          TEXT,
    cr_ids            JSONB NOT NULL DEFAULT '[]'::jsonb,
    idempotency_key   TEXT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CHECK (status IN ('running', 'completed', 'cancelled')),
    CHECK (decision IS NULL OR decision <> 'ALLOW_AUTO')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_agent_runs_workflow
    ON meta_agent_runs (tenant_id, workflow_id)
    WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS meta_playbook_runs (
    id              UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    client_id       UUID NOT NULL,
    run_id          UUID NOT NULL,
    playbook_code   TEXT NOT NULL,
    object_ref      TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS meta_shadow_actions (
    id                    UUID PRIMARY KEY,
    tenant_id             UUID NOT NULL,
    client_id             UUID NOT NULL,
    object_ref            TEXT NOT NULL,
    action                TEXT NOT NULL,
    proposed_at           TIMESTAMPTZ NOT NULL,
    matched_decision_id   TEXT,
    agreement             BOOLEAN,
    cr_ids                JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_meta_shadow_actions_object
    ON meta_shadow_actions (tenant_id, client_id, object_ref, proposed_at DESC);

ALTER TABLE meta_agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_agent_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_agent_runs ON meta_agent_runs;
CREATE POLICY ptt_meta_tenant_meta_agent_runs ON meta_agent_runs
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

ALTER TABLE meta_playbook_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_playbook_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_playbook_runs ON meta_playbook_runs;
CREATE POLICY ptt_meta_tenant_meta_playbook_runs ON meta_playbook_runs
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

ALTER TABLE meta_shadow_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_shadow_actions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_shadow_actions ON meta_shadow_actions;
CREATE POLICY ptt_meta_tenant_meta_shadow_actions ON meta_shadow_actions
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
VALUES ('c10-agent-runs', 'agent runs, playbook runs, and shadow actions')
ON CONFLICT (version) DO NOTHING;
