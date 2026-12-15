-- C1: recommendation rows and feedback. No campaign write table.
-- client_id matches brand-kb / sac / gateway: UUID NOT NULL, with the same client RLS check.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_recommendations (
    id                 UUID PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    client_id          UUID NOT NULL,
    ad_account_id      TEXT NOT NULL,
    type               TEXT NOT NULL,
    object_id          TEXT NOT NULL,
    action             JSONB NOT NULL,
    reason             TEXT NOT NULL,
    evidence           JSONB NOT NULL,
    expected_impact    JSONB NOT NULL,
    confidence         TEXT NOT NULL,
    measurement_method TEXT NOT NULL,
    risk_level         TEXT NOT NULL,
    playbook_code      TEXT NOT NULL,
    status             TEXT NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    idempotency_key    TEXT NOT NULL,
    data_fingerprint   TEXT NOT NULL,
    weak_label         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, idempotency_key),
    UNIQUE (tenant_id, id),
    CHECK (status IN ('chờ duyệt', 'hết hạn', 'accepted_manual', 'từ chối', 'hoãn')),
    CHECK (confidence IN ('thấp', 'trung bình', 'cao')),
    CHECK (risk_level IN ('chua_cau_hinh', 'R2', 'R3', 'R4'))
);

CREATE TABLE IF NOT EXISTS meta_recommendation_feedback (
    id                 UUID PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    recommendation_id  UUID NOT NULL,
    decision           TEXT NOT NULL,
    reason_code        TEXT,
    comment            TEXT,
    decided_by         TEXT NOT NULL,
    manual_task        JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (decision IN ('accept', 'edit_accept', 'reject', 'postpone')),
    CHECK (decision <> 'reject' OR (reason_code IS NOT NULL AND length(btrim(reason_code)) > 0)),
    CONSTRAINT meta_recommendation_feedback_rec_fk
        FOREIGN KEY (tenant_id, recommendation_id)
        REFERENCES meta_recommendations (tenant_id, id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_meta_recommendations_list
    ON meta_recommendations (tenant_id, client_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meta_recommendation_feedback_rec
    ON meta_recommendation_feedback (tenant_id, recommendation_id);

ALTER TABLE meta_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_recommendations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_recommendations ON meta_recommendations;
CREATE POLICY ptt_meta_tenant_meta_recommendations ON meta_recommendations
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

ALTER TABLE meta_recommendation_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_recommendation_feedback FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_recommendation_feedback ON meta_recommendation_feedback;
CREATE POLICY ptt_meta_tenant_meta_recommendation_feedback ON meta_recommendation_feedback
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
VALUES ('c1-recommendations', 'meta recommendations and feedback')
ON CONFLICT (version) DO NOTHING;
