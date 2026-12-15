-- C12: backtest runs. A null pass means a threshold is still unset.
-- Nothing here writes to Meta or raises autonomy.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_backtest_runs (
    id                UUID PRIMARY KEY,
    tenant_id         UUID NOT NULL,
    client_id         UUID NOT NULL,
    ad_account_id     TEXT NOT NULL,
    rule_or_playbook  TEXT NOT NULL,
    code_version      TEXT NOT NULL,
    seed              TEXT NOT NULL,
    period_start      TIMESTAMPTZ,
    period_end        TIMESTAMPTZ,
    metrics           JSONB NOT NULL,
    passed            BOOLEAN,
    reason            TEXT NOT NULL,
    l2_ready          BOOLEAN NOT NULL,
    run_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_meta_backtest_runs_rule
    ON meta_backtest_runs (tenant_id, client_id, rule_or_playbook, run_at DESC);

ALTER TABLE meta_backtest_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_backtest_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_backtest_runs ON meta_backtest_runs;
CREATE POLICY ptt_meta_tenant_meta_backtest_runs ON meta_backtest_runs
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
VALUES ('c12-backtest', 'historical backtest runs')
ON CONFLICT (version) DO NOTHING;
