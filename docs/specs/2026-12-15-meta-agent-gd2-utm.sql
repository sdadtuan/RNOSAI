-- C18: nullable UTM columns. No click-id column. No meta_project_daily (question 43 is open).

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
BEGIN
    IF to_regclass('public.crm_leads') IS NOT NULL THEN
        ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_source TEXT;
        ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_medium TEXT;
        ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_content TEXT;
        ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS utm_term TEXT;
    END IF;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('c18-utm', 'nullable utm columns on crm_leads when that table exists')
ON CONFLICT (version) DO NOTHING;
