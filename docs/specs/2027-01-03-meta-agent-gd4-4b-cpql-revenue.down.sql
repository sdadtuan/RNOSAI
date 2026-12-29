-- GĐ4 4B down. Does not drop 4A tables or columns.
-- conversion_value already written by revenue sync is not reverted.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.meta_revenue_attribution') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_meta_revenue_attribution_tenant_from_client ON meta_revenue_attribution;
    DROP POLICY IF EXISTS ptt_meta_revenue_attribution_tenant ON meta_revenue_attribution;
    DROP TABLE IF EXISTS meta_revenue_attribution;
  END IF;
  IF to_regclass('public.meta_lead_quality_snapshots') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_meta_lead_quality_snapshots_tenant_from_client ON meta_lead_quality_snapshots;
    DROP POLICY IF EXISTS ptt_meta_lead_quality_snapshots_tenant ON meta_lead_quality_snapshots;
    DROP TABLE IF EXISTS meta_lead_quality_snapshots;
  END IF;
  IF to_regclass('public.meta_quality_definitions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_meta_quality_definitions_tenant_from_client ON meta_quality_definitions;
    DROP POLICY IF EXISTS ptt_meta_quality_definitions_tenant ON meta_quality_definitions;
    DROP TABLE IF EXISTS meta_quality_definitions;
  END IF;
  DROP FUNCTION IF EXISTS ptt_meta_gd4_4b_tenant_from_client();
  DROP FUNCTION IF EXISTS ptt_meta_portal_client_tenant(uuid);
  DROP FUNCTION IF EXISTS ptt_meta_lead_timezone(uuid, uuid, text, text);
  DROP FUNCTION IF EXISTS ptt_meta_lead_timezone(uuid, uuid, text);
  DROP FUNCTION IF EXISTS ptt_meta_iana_timezone(text);
  DROP TABLE IF EXISTS ptt_meta_lead_tz_caps;
  DROP TABLE IF EXISTS ptt_meta_iana_timezones;

  IF to_regclass('public.daily_performance') IS NOT NULL THEN
    ALTER TABLE daily_performance DROP COLUMN IF EXISTS leads_qualified;
  END IF;

  DELETE FROM schema_migrations WHERE version = 'gd4-4b-cpql-rev';
END $$;

COMMIT;
