-- Content Agent E3 down. One DO block, so `psql -f` without `-1` cannot drop the columns after the check raises.
-- SET LOCAL row_security = off sits inside that block. Refuses while any new column still holds data.

DO $$
DECLARE
  used bigint;
BEGIN
  SET LOCAL row_security = off;

  IF to_regclass('public.schema_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e4-compliance') THEN
    RAISE EXCEPTION 'content-e3-generation down: roll back content-e4-compliance first';
  END IF;

  IF to_regclass('public.content_items') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_items' AND column_name = 'brief') THEN
    EXECUTE 'SELECT count(*) FROM content_items WHERE brief IS NOT NULL OR hashtags IS NOT NULL OR cta IS NOT NULL
             OR claim_verdict IS NOT NULL OR claim_check IS NOT NULL OR claim_checked_at IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e3-generation down: % content item(s) still hold E3 data; refusing to drop the columns', used;
    END IF;
  END IF;

  IF to_regclass('public.content_variants') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_variants' AND column_name = 'claim_verdict') THEN
    EXECUTE 'SELECT count(*) FROM content_variants WHERE claim_verdict IS NOT NULL OR claim_check IS NOT NULL
             OR claim_checked_at IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e3-generation down: % content variant(s) still hold E3 data; refusing to drop the columns', used;
    END IF;
  END IF;

  IF to_regclass('public.content_generation_costs') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'content_generation_costs' AND column_name = 'role') THEN
    EXECUTE 'SELECT count(*) FROM content_generation_costs WHERE role IS NOT NULL OR model IS NOT NULL
             OR input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR brief_hash IS NOT NULL' INTO used;
    IF used > 0 THEN
      RAISE EXCEPTION 'content-e3-generation down: % generation cost row(s) still hold E3 data; refusing to drop the columns', used;
    END IF;
  END IF;

  ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_claim_verdict_check;
  ALTER TABLE content_items DROP COLUMN IF EXISTS claim_checked_at;
  ALTER TABLE content_items DROP COLUMN IF EXISTS claim_check;
  ALTER TABLE content_items DROP COLUMN IF EXISTS claim_verdict;
  ALTER TABLE content_items DROP COLUMN IF EXISTS cta;
  ALTER TABLE content_items DROP COLUMN IF EXISTS hashtags;
  ALTER TABLE content_items DROP COLUMN IF EXISTS brief;

  ALTER TABLE content_variants DROP CONSTRAINT IF EXISTS content_variants_claim_verdict_check;
  ALTER TABLE content_variants DROP COLUMN IF EXISTS claim_checked_at;
  ALTER TABLE content_variants DROP COLUMN IF EXISTS claim_check;
  ALTER TABLE content_variants DROP COLUMN IF EXISTS claim_verdict;

  ALTER TABLE content_generation_costs DROP COLUMN IF EXISTS brief_hash;
  ALTER TABLE content_generation_costs DROP COLUMN IF EXISTS output_tokens;
  ALTER TABLE content_generation_costs DROP COLUMN IF EXISTS input_tokens;
  ALTER TABLE content_generation_costs DROP COLUMN IF EXISTS model;
  ALTER TABLE content_generation_costs DROP COLUMN IF EXISTS role;

  DELETE FROM schema_migrations WHERE version = 'content-e3-generation';
END $$;
