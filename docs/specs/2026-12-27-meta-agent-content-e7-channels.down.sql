-- Content Agent E7 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- Lifts FORCE temporarily to count rows, then restores FORCE if the down is refused.
-- Refuses while any meta_connections or publish_targets row remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced_conn boolean;
  forced_tgt boolean;
BEGIN
  IF to_regclass('public.meta_connections') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_conn FROM pg_class WHERE oid = 'public.meta_connections'::regclass;
    ALTER TABLE meta_connections NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.publish_targets') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_tgt FROM pg_class WHERE oid = 'public.publish_targets'::regclass;
    ALTER TABLE publish_targets NO FORCE ROW LEVEL SECURITY;
  END IF;

  used := 0;
  IF to_regclass('public.publish_targets') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM publish_targets' INTO used;
    IF used > 0 THEN
      IF forced_tgt THEN
        ALTER TABLE publish_targets FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.meta_connections') IS NOT NULL AND forced_conn THEN
        ALTER TABLE meta_connections FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e7-channels down: % publish_targets row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.meta_connections') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM meta_connections' INTO used;
    IF used > 0 THEN
      IF forced_conn THEN
        ALTER TABLE meta_connections FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.publish_targets') IS NOT NULL AND forced_tgt THEN
        ALTER TABLE publish_targets FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e7-channels down: % meta_connections row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.publish_targets') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_publish_targets_connection_match ON publish_targets;
    DROP TRIGGER IF EXISTS trg_publish_targets_tenant_from_client ON publish_targets;
    DROP POLICY IF EXISTS ptt_content_e7_publish_targets ON publish_targets;
  END IF;
  IF to_regclass('public.meta_connections') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_meta_connections_tenant_from_client ON meta_connections;
    DROP POLICY IF EXISTS ptt_content_e7_meta_connections ON meta_connections;
  END IF;
  DROP TABLE IF EXISTS publish_targets;
  DROP TABLE IF EXISTS meta_connections;
  DROP FUNCTION IF EXISTS ptt_content_e7_target_matches_connection();

  IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = 'admin_tenant') THEN
    SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
      INTO restored
      FROM tenant_role_templates,
           jsonb_array_elements(caps) WITH ORDINALITY
     WHERE role_code = 'admin_tenant'
       AND value #>> '{}' NOT IN ('content_channel:view', 'content_channel:manage');
    UPDATE tenant_role_templates SET caps = restored WHERE role_code = 'admin_tenant';
  END IF;

  DELETE FROM schema_migrations WHERE version = 'content-e7-channels';
END $$;

COMMIT;
