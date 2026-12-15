-- B14: manual decisions for a later backtest. No PII columns.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_human_decisions (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    UUID NOT NULL,
    object_ref   TEXT NOT NULL,
    field        TEXT NOT NULL,
    old_value    TEXT,
    new_value    TEXT,
    actor        TEXT,
    detected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    source       TEXT NOT NULL,
    UNIQUE (tenant_id, object_ref, field, old_value, new_value)
);

INSERT INTO schema_migrations (version, description)
VALUES ('b14-decisions', 'human decisions for later backtest')
ON CONFLICT (version) DO NOTHING;
