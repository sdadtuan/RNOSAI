-- Content Agent E10 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- Lifts FORCE temporarily to count rows, then restores FORCE if the down is refused.
-- Refuses while any content_insights, content_boost_proposals or sac_decisions row remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced_insights boolean;
  forced_boost boolean;
  forced_sac boolean;
  role text;
BEGIN
  IF to_regclass('public.content_insights') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_insights FROM pg_class WHERE oid = 'public.content_insights'::regclass;
    ALTER TABLE content_insights NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.content_boost_proposals') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_boost FROM pg_class WHERE oid = 'public.content_boost_proposals'::regclass;
    ALTER TABLE content_boost_proposals NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.sac_decisions') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_sac FROM pg_class WHERE oid = 'public.sac_decisions'::regclass;
    ALTER TABLE sac_decisions NO FORCE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.content_insights') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_insights' INTO used;
    IF used > 0 THEN
      IF forced_insights THEN ALTER TABLE content_insights FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_boost_proposals') IS NOT NULL AND forced_boost THEN
        ALTER TABLE content_boost_proposals FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.sac_decisions') IS NOT NULL AND forced_sac THEN
        ALTER TABLE sac_decisions FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e10-insights-boost down: % content_insights row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_boost_proposals') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_boost_proposals' INTO used;
    IF used > 0 THEN
      IF forced_boost THEN ALTER TABLE content_boost_proposals FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_insights') IS NOT NULL AND forced_insights THEN
        ALTER TABLE content_insights FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.sac_decisions') IS NOT NULL AND forced_sac THEN
        ALTER TABLE sac_decisions FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e10-insights-boost down: % content_boost_proposals row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.sac_decisions') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM sac_decisions' INTO used;
    IF used > 0 THEN
      IF forced_sac THEN ALTER TABLE sac_decisions FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_insights') IS NOT NULL AND forced_insights THEN
        ALTER TABLE content_insights FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_boost_proposals') IS NOT NULL AND forced_boost THEN
        ALTER TABLE content_boost_proposals FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e10-insights-boost down: % sac_decisions row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.content_insights') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_insights_job_target ON content_insights;
    DROP TRIGGER IF EXISTS trg_content_insights_tenant_from_client ON content_insights;
    DROP POLICY IF EXISTS ptt_content_e10_content_insights ON content_insights;
  END IF;
  IF to_regclass('public.content_boost_proposals') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_boost_proposals_job_target ON content_boost_proposals;
    DROP TRIGGER IF EXISTS trg_content_boost_proposals_tenant_from_client ON content_boost_proposals;
    DROP POLICY IF EXISTS ptt_content_e10_content_boost_proposals ON content_boost_proposals;
  END IF;
  IF to_regclass('public.sac_decisions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_sac_decisions_append_only ON sac_decisions;
    DROP TRIGGER IF EXISTS trg_sac_decisions_tenant_from_client ON sac_decisions;
    DROP POLICY IF EXISTS ptt_content_e10_sac_decisions ON sac_decisions;
  END IF;
  DROP TABLE IF EXISTS content_boost_proposals;
  DROP TABLE IF EXISTS content_insights;
  DROP TABLE IF EXISTS sac_decisions;
  DROP FUNCTION IF EXISTS ptt_content_e10_row_matches_job_target();
  DROP FUNCTION IF EXISTS ptt_content_e10_sac_append_only();

  FOREACH role IN ARRAY ARRAY['admin_tenant', 'approver', 'editor', 'account_manager']
  LOOP
    IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = role) THEN
      SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
        INTO restored
        FROM tenant_role_templates,
             jsonb_array_elements(caps) WITH ORDINALITY
       WHERE role_code = role
         AND value #>> '{}' NOT IN ('content_insights:view', 'content_boost:propose');
      UPDATE tenant_role_templates SET caps = restored WHERE role_code = role;
    END IF;
  END LOOP;

  DELETE FROM schema_migrations WHERE version = 'content-e10-insights-boost';
END $$;

COMMIT;
