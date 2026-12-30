-- SEO UAT consolidated. Additive only. Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL 15, database rnosaidb, host port 5433. Do not run on port 5432.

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
