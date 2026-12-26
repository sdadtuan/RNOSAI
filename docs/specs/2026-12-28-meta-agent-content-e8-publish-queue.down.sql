-- Content Agent E8 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- Lifts FORCE temporarily to count rows, then restores FORCE if the down is refused.
-- Refuses while any publish_attempts or publish_jobs row remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced_jobs boolean;
  forced_attempts boolean;
BEGIN
  IF to_regclass('public.publish_jobs') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_jobs FROM pg_class WHERE oid = 'public.publish_jobs'::regclass;
    ALTER TABLE publish_jobs NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.publish_attempts') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_attempts FROM pg_class WHERE oid = 'public.publish_attempts'::regclass;
    ALTER TABLE publish_attempts NO FORCE ROW LEVEL SECURITY;
  END IF;

  used := 0;
  IF to_regclass('public.publish_attempts') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM publish_attempts' INTO used;
    IF used > 0 THEN
      IF forced_attempts THEN
        ALTER TABLE publish_attempts FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.publish_jobs') IS NOT NULL AND forced_jobs THEN
        ALTER TABLE publish_jobs FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e8-publish-queue down: % publish_attempts row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.publish_jobs') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM publish_jobs' INTO used;
    IF used > 0 THEN
      IF forced_jobs THEN
        ALTER TABLE publish_jobs FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.publish_attempts') IS NOT NULL AND forced_attempts THEN
        ALTER TABLE publish_attempts FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e8-publish-queue down: % publish_jobs row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.publish_attempts') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_publish_attempts_job_match ON publish_attempts;
    DROP TRIGGER IF EXISTS trg_publish_attempts_tenant_from_client ON publish_attempts;
    DROP POLICY IF EXISTS ptt_content_e8_publish_attempts ON publish_attempts;
  END IF;
  IF to_regclass('public.publish_jobs') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_publish_jobs_parents_match ON publish_jobs;
    DROP TRIGGER IF EXISTS trg_publish_jobs_tenant_from_client ON publish_jobs;
    DROP POLICY IF EXISTS ptt_content_e8_publish_jobs ON publish_jobs;
  END IF;
  DROP TABLE IF EXISTS publish_attempts;
  DROP TABLE IF EXISTS publish_jobs;
  DROP FUNCTION IF EXISTS ptt_content_e8_attempt_matches_job();
  DROP FUNCTION IF EXISTS ptt_content_e8_job_matches_parents();

  IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = 'admin_tenant') THEN
    SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
      INTO restored
      FROM tenant_role_templates,
           jsonb_array_elements(caps) WITH ORDINALITY
     WHERE role_code = 'admin_tenant'
       AND value #>> '{}' NOT IN ('content_publish:view', 'content_publish:manage');
    UPDATE tenant_role_templates SET caps = restored WHERE role_code = 'admin_tenant';
  END IF;

  DELETE FROM schema_migrations WHERE version = 'content-e8-publish-queue';
END $$;

COMMIT;
