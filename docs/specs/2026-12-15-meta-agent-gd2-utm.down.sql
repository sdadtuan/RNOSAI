DO $$
BEGIN
    IF to_regclass('public.crm_leads') IS NOT NULL THEN
        ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_source;
        ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_medium;
        ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_content;
        ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_term;
    END IF;
END $$;

DELETE FROM schema_migrations WHERE version = 'c18-utm';
