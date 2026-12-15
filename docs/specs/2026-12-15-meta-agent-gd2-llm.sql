-- C15: LLM spend ledger. Amounts are USD. No prompt text is stored.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_llm_spend (
    id            UUID PRIMARY KEY,
    tenant_id     UUID NOT NULL,
    client_id     UUID NOT NULL,
    user_id       TEXT NOT NULL,
    role_name     TEXT NOT NULL,
    task_name     TEXT NOT NULL,
    model_name    TEXT NOT NULL,
    usage_kind    TEXT NOT NULL,
    input_tokens  INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cost_usd      NUMERIC(18, 8) NOT NULL,
    price_warning TEXT NOT NULL DEFAULT '',
    period_day    DATE NOT NULL,
    period_month  DATE NOT NULL,
    status        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (status IN ('reserved', 'posted')),
    CHECK (usage_kind IN ('chat', 'background'))
);

CREATE INDEX IF NOT EXISTS idx_meta_llm_spend_tenant_day
    ON meta_llm_spend (tenant_id, period_day);
CREATE INDEX IF NOT EXISTS idx_meta_llm_spend_tenant_month
    ON meta_llm_spend (tenant_id, period_month);
CREATE INDEX IF NOT EXISTS idx_meta_llm_spend_role_month
    ON meta_llm_spend (tenant_id, user_id, role_name, period_month);

ALTER TABLE meta_llm_spend ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_llm_spend FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_llm_spend ON meta_llm_spend;
CREATE POLICY ptt_meta_tenant_meta_llm_spend ON meta_llm_spend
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

CREATE TABLE IF NOT EXISTS meta_llm_platform_spend (
    period_kind  TEXT NOT NULL,
    period_start DATE NOT NULL,
    cost_usd     NUMERIC(18, 8) NOT NULL,
    PRIMARY KEY (period_kind, period_start)
);

ALTER TABLE meta_llm_platform_spend ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_llm_platform_spend FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_platform_llm_spend ON meta_llm_platform_spend;
CREATE POLICY ptt_meta_platform_llm_spend ON meta_llm_platform_spend
    USING (true)
    WITH CHECK (true);

INSERT INTO schema_migrations (version, description)
VALUES ('c15-llm', 'llm spend ledger and platform counter')
ON CONFLICT (version) DO NOTHING;
