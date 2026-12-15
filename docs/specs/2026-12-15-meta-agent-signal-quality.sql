-- B13: read-only signal quality snapshots and parameter flags.
-- No raw email, phone, IP, or user agent columns.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_signal_quality_snapshots (
    id                   UUID PRIMARY KEY,
    tenant_id            UUID NOT NULL,
    dataset_id           TEXT NOT NULL,
    event_name           TEXT NOT NULL,
    snapshot_date        DATE NOT NULL,
    emq_score            NUMERIC,
    match_keys           JSONB NOT NULL DEFAULT '{}'::jsonb,
    event_coverage_pct   NUMERIC,
    dedupe               JSONB,
    freshness            JSONB,
    source               TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_capi_param_checks (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    event_name  TEXT NOT NULL,
    checks      JSONB NOT NULL,
    ok          BOOLEAN NOT NULL,
    checked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schema_migrations (version, description)
VALUES ('b13-signal', 'signal quality snapshots and param flags')
ON CONFLICT (version) DO NOTHING;
