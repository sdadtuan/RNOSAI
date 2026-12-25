-- Content Agent E6 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- SET LOCAL row_security = off sits inside that block. Refuses while any E6 row or E6 column value remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced boolean;
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'content_approvals', 'content_approval_events', 'content_crisis_events',
    'content_template_approvals', 'content_auto_approvals', 'client_delegations',
    'business_calendars', 'business_holidays'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    SELECT relforcerowsecurity INTO forced FROM pg_class WHERE oid = ('public.' || tbl)::regclass;
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
    PERFORM set_config('ptt.e6.force.' || tbl, CASE WHEN forced THEN '1' ELSE '0' END, true);
  END LOOP;

  IF to_regclass('public.content_approval_events') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_approval_events' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % approval event(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_crisis_events') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_crisis_events' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % crisis event(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_template_approvals') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_template_approvals' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % template approval(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_approvals') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_approvals' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % approval cycle(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.client_delegations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'client_delegations'
                   AND column_name = 'evidence_sha256') THEN
    EXECUTE $q$
      SELECT count(*) FROM client_delegations
       WHERE evidence_sha256 IS NOT NULL
          OR template_hashes IS DISTINCT FROM '{}'::jsonb
    $q$ INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % delegation(s) still carry E6 evidence; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.business_calendars') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'business_calendars'
                   AND column_name = 'configured_at') THEN
    EXECUTE $q$
      SELECT count(*) FROM business_calendars
       WHERE configured_at IS NOT NULL
          OR configured_by IS NOT NULL
          OR confirmed_years IS DISTINCT FROM '[]'::jsonb
    $q$ INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % configured business calendar(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.business_holidays') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM business_holidays' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % business holiday(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_auto_approvals') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_auto_approvals'
                   AND column_name = 'mode') THEN
    EXECUTE $q$
      SELECT count(*) FROM content_auto_approvals
       WHERE mode IS NOT NULL OR would_auto IS NOT NULL OR human_outcome IS NOT NULL
          OR approval_id IS NOT NULL OR variant_id IS NOT NULL
    $q$ INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e6-approval down: % shadow approval row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.content_approval_events') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_approval_events_append_only ON content_approval_events;
    DROP TRIGGER IF EXISTS trg_content_approval_events_tenant_from_client ON content_approval_events;
    DROP POLICY IF EXISTS ptt_content_e6_content_approval_events ON content_approval_events;
  END IF;
  IF to_regclass('public.content_crisis_events') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_crisis_events_append_only ON content_crisis_events;
    DROP TRIGGER IF EXISTS trg_content_crisis_events_tenant_from_client ON content_crisis_events;
    DROP POLICY IF EXISTS ptt_content_e6_content_crisis_events ON content_crisis_events;
  END IF;
  IF to_regclass('public.content_template_approvals') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_template_approvals_tenant_from_client ON content_template_approvals;
    DROP POLICY IF EXISTS ptt_content_e6_content_template_approvals ON content_template_approvals;
  END IF;
  IF to_regclass('public.content_approvals') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_approvals_client_item ON content_approvals;
    DROP TRIGGER IF EXISTS trg_content_approvals_tenant_from_client ON content_approvals;
    DROP POLICY IF EXISTS ptt_content_e6_content_approvals ON content_approvals;
    DROP POLICY IF EXISTS ptt_content_tenant_content_approvals ON content_approvals;
    CREATE POLICY ptt_content_tenant_content_approvals ON content_approvals
      USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
      WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
  END IF;

  DROP TABLE IF EXISTS content_approval_events;
  DROP TABLE IF EXISTS content_crisis_events;
  DROP TABLE IF EXISTS content_template_approvals;
  DROP FUNCTION IF EXISTS ptt_content_e6_append_only();
  DROP FUNCTION IF EXISTS ptt_content_e6_client_matches_item();

  DROP INDEX IF EXISTS idx_content_approvals_open_variant;
  DROP INDEX IF EXISTS idx_content_approvals_open_item;
  DROP INDEX IF EXISTS idx_content_approvals_client;

  IF to_regclass('public.content_auto_approvals') IS NOT NULL THEN
    ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_approval_fk;
    ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_variant_fk;
  END IF;

  ALTER TABLE content_approvals DROP CONSTRAINT IF EXISTS content_approvals_variant_fk;
  ALTER TABLE content_approvals DROP CONSTRAINT IF EXISTS content_approvals_rejection_side_check;
  ALTER TABLE content_approvals DROP CONSTRAINT IF EXISTS content_approvals_tenant_id_key;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS exported_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS approval_expires_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS approved_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS rejection_side;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS invalidated_reason;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_request_fingerprint;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_requested_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_requested_by;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_fingerprint;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_confirm_reason;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_confirmed_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_confirmed_by;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_reason;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS expedite_requested;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS level_reasons;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS policy_snapshot;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS calendar_snapshot;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS client_visible_at;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS client_approver_id;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS internal_approver_id;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS am_approver_id;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS editor_approver_id;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS submitted_by;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS content_snapshot;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS fingerprint;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS variant_id;
  ALTER TABLE content_approvals DROP COLUMN IF EXISTS client_id;

  ALTER TABLE client_delegations DROP COLUMN IF EXISTS template_hashes;
  ALTER TABLE client_delegations DROP COLUMN IF EXISTS evidence_sha256;

  ALTER TABLE business_calendars DROP CONSTRAINT IF EXISTS business_calendars_configured_pair;
  ALTER TABLE business_calendars DROP COLUMN IF EXISTS confirmed_years;
  ALTER TABLE business_calendars DROP COLUMN IF EXISTS configured_by;
  ALTER TABLE business_calendars DROP COLUMN IF EXISTS configured_at;

  ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_human_outcome_check;
  ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_mode_check;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS human_outcome;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS would_auto;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS mode;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS approval_id;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS variant_id;
  ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS client_id;

  IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = 'admin_tenant') THEN
    SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
      INTO restored
      FROM tenant_role_templates,
           jsonb_array_elements(caps) WITH ORDINALITY
     WHERE role_code = 'admin_tenant'
       AND value #>> '{}' NOT IN (
         'content_calendar_hours:manage',
         'content_delegation:manage',
         'content:expedite_ca3',
         'content:crisis_mode'
       );
    UPDATE tenant_role_templates SET caps = restored WHERE role_code = 'admin_tenant';
  END IF;

  DELETE FROM schema_migrations WHERE version = 'content-e6-approval';

  FOREACH tbl IN ARRAY ARRAY[
    'content_approvals', 'content_auto_approvals', 'client_delegations',
    'business_calendars', 'business_holidays'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    IF current_setting('ptt.e6.force.' || tbl, true) = '1' THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END $$;

COMMIT;
