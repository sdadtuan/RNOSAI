-- Content Agent E1 down: remove what content-gd1-schema.sql added, nothing else. Run in ONE transaction (psql -1).
-- Safe to run again. brand_kits, kb_sources, kb_claims, meta_client_context and the GĐ0–GĐ3 ads tables are not touched.
-- The editor role template is removed only when it still has the E1 caps; an assignment to it stops the down.
-- Dropping the tables drops their rows.

DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e2-planning') THEN
    RAISE EXCEPTION 'content-gd1-schema down: roll back content-e2-planning first';
  END IF;
  IF to_regclass('public.tenant_role_assignments') IS NOT NULL
     AND EXISTS (SELECT 1 FROM tenant_role_assignments WHERE role_code = 'editor') THEN
    RAISE EXCEPTION 'content-gd1-schema down: the editor role is assigned; remove the assignments first';
  END IF;
END $$;

DROP TABLE IF EXISTS business_holidays;
DROP TABLE IF EXISTS business_calendars;
DROP TABLE IF EXISTS content_trust_scores;
DROP TABLE IF EXISTS content_auto_approvals;
DROP TABLE IF EXISTS content_generation_costs;
DROP TABLE IF EXISTS content_approvals;
DROP TABLE IF EXISTS client_delegations;
DROP TABLE IF EXISTS content_compliance_checks;
DROP TABLE IF EXISTS asset_provenance;
DROP TABLE IF EXISTS content_assets;
DROP TABLE IF EXISTS content_variants;
DROP TABLE IF EXISTS content_items;
DROP TABLE IF EXISTS content_calendar;
DROP TABLE IF EXISTS content_pillars;

DROP FUNCTION IF EXISTS ptt_content_tenant_from_client();

DO $$
BEGIN
  IF to_regclass('public.tenant_role_templates') IS NOT NULL THEN
    DELETE FROM tenant_role_templates
    WHERE role_code = 'editor' AND caps = '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb;
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = 'content-gd1-schema';
