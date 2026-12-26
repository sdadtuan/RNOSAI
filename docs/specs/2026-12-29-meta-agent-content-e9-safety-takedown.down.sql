-- Content Agent E9 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- Lifts FORCE temporarily to count rows, then restores FORCE if the down is refused.
-- Refuses while any K6, CB-12, content_kill_actions or content_post_requests row remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced_actions boolean;
  forced_requests boolean;
  kill_con text;
  breaker_con text;
  role text;
  cap text;
BEGIN
  IF to_regclass('public.content_kill_actions') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_actions FROM pg_class WHERE oid = 'public.content_kill_actions'::regclass;
    ALTER TABLE content_kill_actions NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.content_post_requests') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_requests FROM pg_class WHERE oid = 'public.content_post_requests'::regclass;
    ALTER TABLE content_post_requests NO FORCE ROW LEVEL SECURITY;
  END IF;

  used := 0;
  IF to_regclass('public.meta_kill_switches') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM meta_kill_switches WHERE level = ''K6''' INTO used;
    IF used > 0 THEN
      IF to_regclass('public.content_kill_actions') IS NOT NULL AND forced_actions THEN
        ALTER TABLE content_kill_actions FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_post_requests') IS NOT NULL AND forced_requests THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e9-safety-takedown down: % K6 row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.meta_circuit_breakers') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM meta_circuit_breakers WHERE breaker_code = ''CB-12''' INTO used;
    IF used > 0 THEN
      IF to_regclass('public.content_kill_actions') IS NOT NULL AND forced_actions THEN
        ALTER TABLE content_kill_actions FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_post_requests') IS NOT NULL AND forced_requests THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e9-safety-takedown down: % CB-12 row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_kill_actions') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_kill_actions' INTO used;
    IF used > 0 THEN
      IF forced_actions THEN
        ALTER TABLE content_kill_actions FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_post_requests') IS NOT NULL AND forced_requests THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e9-safety-takedown down: % content_kill_actions row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_post_requests') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_post_requests' INTO used;
    IF used > 0 THEN
      IF forced_requests THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_kill_actions') IS NOT NULL AND forced_actions THEN
        ALTER TABLE content_kill_actions FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e9-safety-takedown down: % content_post_requests row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.content_kill_actions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_kill_actions_job_match ON content_kill_actions;
    DROP TRIGGER IF EXISTS trg_content_kill_actions_tenant_from_client ON content_kill_actions;
    DROP POLICY IF EXISTS ptt_content_e9_content_kill_actions ON content_kill_actions;
  END IF;
  IF to_regclass('public.content_post_requests') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_content_post_requests_job_match ON content_post_requests;
    DROP TRIGGER IF EXISTS trg_content_post_requests_tenant_from_client ON content_post_requests;
    DROP POLICY IF EXISTS ptt_content_e9_content_post_requests ON content_post_requests;
  END IF;
  DROP TABLE IF EXISTS content_kill_actions;
  DROP TABLE IF EXISTS content_post_requests;
  DROP FUNCTION IF EXISTS ptt_content_e9_row_matches_job();

  IF to_regclass('public.meta_kill_switches') IS NOT NULL THEN
    SELECT c.conname INTO kill_con
      FROM pg_constraint c
     WHERE c.conrelid = 'public.meta_kill_switches'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%level%'
       AND pg_get_constraintdef(c.oid) ILIKE '%K0%'
     LIMIT 1;
    IF kill_con IS NOT NULL THEN
      EXECUTE format('ALTER TABLE meta_kill_switches DROP CONSTRAINT %I', kill_con);
    END IF;
    ALTER TABLE meta_kill_switches
      ADD CONSTRAINT meta_kill_switches_level_check
      CHECK (level IN ('K0', 'K1', 'K2', 'K3', 'K4', 'K5'));
  END IF;
  IF to_regclass('public.meta_circuit_breakers') IS NOT NULL THEN
    SELECT c.conname INTO breaker_con
      FROM pg_constraint c
     WHERE c.conrelid = 'public.meta_circuit_breakers'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%breaker_code%'
       AND pg_get_constraintdef(c.oid) ILIKE '%CB-01%'
     LIMIT 1;
    IF breaker_con IS NOT NULL THEN
      EXECUTE format('ALTER TABLE meta_circuit_breakers DROP CONSTRAINT %I', breaker_con);
    END IF;
    ALTER TABLE meta_circuit_breakers
      ADD CONSTRAINT meta_circuit_breakers_breaker_code_check
      CHECK (breaker_code IN (
        'CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06',
        'CB-07', 'CB-08', 'CB-09', 'CB-10', 'CB-11'
      ));
  END IF;

  FOREACH role IN ARRAY ARRAY['admin_tenant', 'approver', 'editor', 'account_manager']
  LOOP
    IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = role) THEN
      SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
        INTO restored
        FROM tenant_role_templates,
             jsonb_array_elements(caps) WITH ORDINALITY
       WHERE role_code = role
         AND value #>> '{}' NOT IN (
           'content_kill:view', 'content_kill:activate', 'content_kill:deactivate',
           'content_breaker:reset', 'content_post:request', 'content_post:execute'
         );
      UPDATE tenant_role_templates SET caps = restored WHERE role_code = role;
    END IF;
  END LOOP;

  DELETE FROM schema_migrations WHERE version = 'content-e9-safety-takedown';
END $$;

COMMIT;
