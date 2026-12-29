-- GĐ4 4A down. Does not drop C18 utm_source/medium/content/term.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.meta_lead_attribution') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_meta_lead_attribution_tenant_from_client ON meta_lead_attribution;
    DROP POLICY IF EXISTS ptt_meta_lead_attribution_tenant ON meta_lead_attribution;
    DROP TABLE IF EXISTS meta_lead_attribution;
  END IF;
  DROP FUNCTION IF EXISTS ptt_meta_lead_attr_tenant_from_client();
  DROP FUNCTION IF EXISTS ptt_meta_lead_timezone(uuid, uuid, text);
  DROP FUNCTION IF EXISTS ptt_meta_iana_timezone(text);

  IF to_regclass('public.crm_leads') IS NOT NULL THEN
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_campaign;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS fbclid;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS meta_campaign_id;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS meta_adset_id;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS meta_ad_id;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS meta_leadgen_id;
    ALTER TABLE crm_leads DROP COLUMN IF EXISTS utm_captured_at;
  END IF;

  IF to_regclass('public.daily_performance') IS NOT NULL THEN
    ALTER TABLE daily_performance DROP COLUMN IF EXISTS conversion_value_platform;
    ALTER TABLE daily_performance DROP COLUMN IF EXISTS conversions_platform;
  END IF;

  DELETE FROM schema_migrations WHERE version = 'gd4-4a-crm-attr';
END $$;

COMMIT;
