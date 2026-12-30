-- SEO UAT consolidated. Additive only. Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL 15, database rnosaidb, host port 5433. Do not run on port 5432.
--
-- Read-only duplicate listing. Run this SELECT first. Do not write.
-- If any row is returned, STOP. Do not DROP CONSTRAINT.
-- SELECT customer_id, phrase, COUNT(*) AS row_count,
--        array_agg(locale ORDER BY locale) AS locales
--   FROM seo_aeo.seo_rank_tracked_keywords
--  GROUP BY customer_id, phrase
-- HAVING COUNT(*) > 1
--  ORDER BY customer_id, phrase;
--
-- The same check runs inside the transaction below. Duplicate (customer_id, phrase)
-- raises an error before DROP CONSTRAINT, and the whole transaction rolls back.

BEGIN;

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

  IF old_constraint_exists THEN
    SELECT COUNT(*) INTO dup_count
      FROM (
        SELECT customer_id, phrase
          FROM seo_aeo.seo_rank_tracked_keywords
         GROUP BY customer_id, phrase
        HAVING COUNT(*) > 1
      ) dups;

    IF dup_count > 0 THEN
      RAISE EXCEPTION
        'seo-uat-consolidated: % duplicate (customer_id, phrase) group(s) on seo_aeo.seo_rank_tracked_keywords; STOP, do not DROP CONSTRAINT',
        dup_count;
    END IF;
  END IF;
END $$;

ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;
ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS http_status INT;

ALTER TABLE seo_aeo.seo_technical_issues ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;

ALTER TABLE seo_aeo.seo_rank_snapshots ADD COLUMN IF NOT EXISTS market TEXT;
ALTER TABLE seo_aeo.seo_rank_snapshots ADD COLUMN IF NOT EXISTS device TEXT;

ALTER TABLE seo_aeo.seo_rank_tracked_keywords ADD COLUMN IF NOT EXISTS market TEXT NOT NULL DEFAULT 'VN';
ALTER TABLE seo_aeo.seo_rank_tracked_keywords ADD COLUMN IF NOT EXISTS device TEXT NOT NULL DEFAULT 'desktop';
ALTER TABLE seo_aeo.seo_rank_tracked_keywords DROP CONSTRAINT IF EXISTS seo_rank_tracked_keywords_customer_id_phrase_locale_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_rank_kw_customer_phrase_market_device
  ON seo_aeo.seo_rank_tracked_keywords (customer_id, phrase, market, device);

-- Read-only duplicate listing after normalize (do not run writes on production):
-- SELECT customer_id, lower(regexp_replace(trim(phrase), '[.,;:!?…]+$', '')) AS norm, market, device, COUNT(*)
--   FROM seo_aeo.seo_rank_tracked_keywords
--  GROUP BY 1, 2, 3, 4 HAVING COUNT(*) > 1;

CREATE INDEX IF NOT EXISTS idx_seo_agent_issues_site_status
  ON seo_agent_issues (site_id, status);

COMMIT;
