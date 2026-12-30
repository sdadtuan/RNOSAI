-- Rollback for deploy/sql/seo-uat-consolidated.sql
-- Target: PostgreSQL 15, database rnosaidb, host port 5433. Do not run on port 5432.
--
-- Read-only duplicate listing before restoring the old unique constraint.
-- If any row is returned, STOP. Do not ADD CONSTRAINT.
-- SELECT customer_id, phrase, locale, COUNT(*) AS row_count
--   FROM seo_aeo.seo_rank_tracked_keywords
--  GROUP BY customer_id, phrase, locale
-- HAVING COUNT(*) > 1
--  ORDER BY customer_id, phrase, locale;

BEGIN;

DROP INDEX IF EXISTS idx_seo_agent_issues_site_status;

DROP INDEX IF EXISTS seo_aeo.uq_seo_rank_kw_customer_phrase_market_device;
ALTER TABLE seo_aeo.seo_rank_tracked_keywords DROP COLUMN IF EXISTS device;
ALTER TABLE seo_aeo.seo_rank_tracked_keywords DROP COLUMN IF EXISTS market;

DO $$
DECLARE
  old_constraint_exists boolean;
  dup_count integer;
BEGIN
  SELECT EXISTS (
    SELECT 1
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     WHERE nsp.nspname = 'seo_aeo'
       AND rel.relname = 'seo_rank_tracked_keywords'
       AND con.conname = 'seo_rank_tracked_keywords_customer_id_phrase_locale_key'
  ) INTO old_constraint_exists;

  IF NOT old_constraint_exists THEN
    SELECT COUNT(*) INTO dup_count
      FROM (
        SELECT customer_id, phrase, locale
          FROM seo_aeo.seo_rank_tracked_keywords
         GROUP BY customer_id, phrase, locale
        HAVING COUNT(*) > 1
      ) dups;

    IF dup_count > 0 THEN
      RAISE EXCEPTION
        'seo-uat-consolidated-rollback: % duplicate (customer_id, phrase, locale) group(s); STOP, do not ADD CONSTRAINT',
        dup_count;
    END IF;

    ALTER TABLE seo_aeo.seo_rank_tracked_keywords
      ADD CONSTRAINT seo_rank_tracked_keywords_customer_id_phrase_locale_key UNIQUE (customer_id, phrase, locale);
  END IF;
END $$;

ALTER TABLE seo_aeo.seo_rank_snapshots DROP COLUMN IF EXISTS device;
ALTER TABLE seo_aeo.seo_rank_snapshots DROP COLUMN IF EXISTS market;

ALTER TABLE seo_aeo.seo_technical_issues DROP COLUMN IF EXISTS last_checked_at;

ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS http_status;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS resolved_at;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS last_checked_at;

COMMIT;
