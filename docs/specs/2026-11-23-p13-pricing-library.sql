-- P13 pricing library (Excel QA124). Idempotent additive DDL.
-- Down: manual — drop new tables / columns if rolling back code only.

CREATE TABLE IF NOT EXISTS crm_quote_roles (
    role_id              VARCHAR(16) PRIMARY KEY,
    name                 TEXT NOT NULL,
    productive_hours     NUMERIC(8,2) NOT NULL DEFAULT 140,
    reference_hourly     BIGINT,
    applied_hourly       BIGINT,
    staff_status         TEXT,
    position_code        VARCHAR(32),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by           TEXT
);

CREATE TABLE IF NOT EXISTS crm_quote_pricing_config (
    id                   SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    management_fee_pct   NUMERIC(7,6) NOT NULL DEFAULT 0.08,
    target_margin_pct    NUMERIC(7,6) NOT NULL DEFAULT 0.40,
    default_productive_hours NUMERIC(8,2) NOT NULL DEFAULT 140,
    library_version      TEXT,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by           TEXT
);

ALTER TABLE crm_quote_pricing_config ADD COLUMN IF NOT EXISTS updated_by TEXT;

INSERT INTO crm_quote_pricing_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS quote_role_id VARCHAR(16);
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS task_description TEXT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS default_hourly_rate BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS default_labor_cost BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS default_management_fee BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS default_sell_price BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_hourly_rate BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_labor_cost BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_management_fee BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_sell_price BIGINT;
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_margin_pct NUMERIC(7,6);
ALTER TABLE crm_service_items ADD COLUMN IF NOT EXISTS override_management_fee_pct NUMERIC(7,6);

CREATE INDEX IF NOT EXISTS idx_crm_service_items_quote_role ON crm_service_items (quote_role_id);

INSERT INTO schema_migrations (version, description) VALUES
    ('2026-11-23-p13-pricing-library', 'Quote roles, pricing config, task pricing columns')
ON CONFLICT (version) DO NOTHING;