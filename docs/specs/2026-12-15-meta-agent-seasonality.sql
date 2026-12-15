-- B12: seasonality calendar and handoffs. No holiday rows are inserted.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_seasonality_calendar (
    id               UUID PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    client_id        UUID,
    date_from        DATE NOT NULL,
    date_to          DATE NOT NULL,
    label            TEXT NOT NULL,
    expected_effect  TEXT NOT NULL,
    factor           NUMERIC,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_handoffs (
    id             UUID PRIMARY KEY,
    tenant_id      UUID NOT NULL,
    ad_account_id  TEXT NOT NULL,
    reason_code    TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at    TIMESTAMPTZ
);

INSERT INTO schema_migrations (version, description)
VALUES ('b12-season', 'seasonality calendar and handoffs')
ON CONFLICT (version) DO NOTHING;
