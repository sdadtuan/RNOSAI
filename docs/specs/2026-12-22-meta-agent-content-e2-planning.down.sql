-- Content Agent E2 down. One DO block, so `psql -f` without `-1` cannot drop the columns after the check raises.
-- SET LOCAL row_security = off sits inside that block: outside a transaction it would only warn, and a table owner
-- without BYPASSRLS would see 0 rows under FORCE RLS and drop approval data.
-- Refuses while any slot still records an approver or any item has a channel. Removes content_calendar:manage from
-- editor only when editor has exactly the three E2 caps. Touches no other template, table or policy.
-- Refuses while content-e3-generation is applied, so E3 columns are not left on a rolled-back E2.

DO $$
DECLARE
  used bigint;
BEGIN
  SET LOCAL row_security = off;
  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e3-generation') THEN
    RAISE EXCEPTION 'content-e2-planning down: roll back content-e3-generation first';
  END IF;
  IF to_regclass('public.content_calendar') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_calendar' AND column_name = 'approved_at') THEN
    EXECUTE 'SELECT count(*) FROM content_calendar WHERE approved_by IS NOT NULL OR approved_at IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e2-planning down: % calendar slot(s) record an approver; refusing to drop the columns', used;
    END IF;
  END IF;
  IF to_regclass('public.content_items') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_items' AND column_name = 'channel') THEN
    EXECUTE 'SELECT count(*) FROM content_items WHERE channel IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e2-planning down: % content item(s) have a channel; refusing to drop the column', used;
    END IF;
  END IF;

  ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_channel_check;
  ALTER TABLE content_items DROP COLUMN IF EXISTS channel;
  ALTER TABLE content_calendar DROP CONSTRAINT IF EXISTS content_calendar_approval_pair;
  ALTER TABLE content_calendar DROP COLUMN IF EXISTS approved_at;
  ALTER TABLE content_calendar DROP COLUMN IF EXISTS approved_by;

  UPDATE tenant_role_templates
  SET caps = '["content:approve_ca1", "content:approve_ca2_editor"]'::jsonb
  WHERE role_code = 'editor'
    AND caps = '["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]'::jsonb;

  DELETE FROM schema_migrations WHERE version = 'content-e2-planning';
END $$;
