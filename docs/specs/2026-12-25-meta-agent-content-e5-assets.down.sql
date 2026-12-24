-- Content Agent E5 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- SET LOCAL row_security = off sits inside that block. Refuses while jobs, prompts, reviews, or assets with client_id remain.

DO $$
DECLARE
  used bigint;
BEGIN
  SET LOCAL row_security = off;

  IF to_regclass('public.asset_generation_jobs') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM asset_generation_jobs' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e5-assets down: % generation job(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.asset_prompts') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM asset_prompts' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e5-assets down: % prompt row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.asset_reviews') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM asset_reviews' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e5-assets down: % review row(s) remain; refusing to roll back', used;
    END IF;
  END IF;
  IF to_regclass('public.content_assets') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_assets' AND column_name = 'client_id') THEN
    EXECUTE 'SELECT count(*) FROM content_assets WHERE client_id IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e5-assets down: % asset(s) still have client_id; refusing to roll back', used;
    END IF;
  END IF;

  DROP FUNCTION IF EXISTS ptt_content_purge_expired_prompts();
  DROP TABLE IF EXISTS asset_reviews;
  DROP TABLE IF EXISTS asset_prompts;
  DROP TABLE IF EXISTS asset_generation_jobs;
  DROP TRIGGER IF EXISTS trg_content_assets_client_guard ON content_assets;
  DROP FUNCTION IF EXISTS ptt_content_asset_client_guard();
  ALTER TABLE content_assets DROP CONSTRAINT IF EXISTS content_assets_source_fk;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS content_sha256;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS height;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS width;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS source_asset_id;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS selected;
  ALTER TABLE content_assets DROP COLUMN IF EXISTS client_id;
  DELETE FROM schema_migrations WHERE version = 'content-e5-assets';
END $$;
