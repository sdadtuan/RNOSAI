-- Content Agent E4 down. One DO block, so `psql -f` without `-1` cannot drop the column after the check raises.
-- SET LOCAL row_security = off sits inside that block. Refuses while a variant still requires disclosure
-- or a compliance check row exists.

DO $$
DECLARE
  used bigint;
BEGIN
  SET LOCAL row_security = off;

  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e5-assets') THEN
    RAISE EXCEPTION 'content-e4-compliance down: roll back content-e5-assets first';
  END IF;

  IF to_regclass('public.content_variants') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_variants'
                   AND column_name = 'ai_disclosure_required') THEN
    EXECUTE 'SELECT count(*) FROM content_variants WHERE ai_disclosure_required' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e4-compliance down: % content variant(s) still require AI disclosure; refusing to drop the column', used;
    END IF;
  END IF;

  IF to_regclass('public.content_compliance_checks') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM content_compliance_checks' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e4-compliance down: % compliance check row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  ALTER TABLE content_variants DROP COLUMN IF EXISTS ai_disclosure_required;
  DELETE FROM schema_migrations WHERE version = 'content-e4-compliance';
END $$;
