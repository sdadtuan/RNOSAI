-- B9: digest columns on meta_report_schedules and verifier results.
-- Existing email schedules stay valid: new columns have defaults.
-- tenant_id is added only when B3 has not added it yet.

ALTER TABLE meta_report_schedules
    ADD COLUMN IF NOT EXISTS tenant_id UUID;

ALTER TABLE meta_report_schedules
    ADD COLUMN IF NOT EXISTS report_kind TEXT NOT NULL DEFAULT 'email';

ALTER TABLE meta_report_schedules
    DROP CONSTRAINT IF EXISTS meta_report_schedules_report_kind_check;

ALTER TABLE meta_report_schedules
    ADD CONSTRAINT meta_report_schedules_report_kind_check
    CHECK (report_kind IN ('email', 'daily_digest', 'weekly_digest'));

ALTER TABLE meta_report_schedules
    ADD COLUMN IF NOT EXISTS channels JSONB NOT NULL DEFAULT '["email"]'::jsonb;

ALTER TABLE meta_report_schedules
    ADD COLUMN IF NOT EXISTS send_timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh';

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

INSERT INTO schema_migrations (version, description)
VALUES ('b9-digest', 'digest channels and verifier results')
ON CONFLICT (version) DO NOTHING;
