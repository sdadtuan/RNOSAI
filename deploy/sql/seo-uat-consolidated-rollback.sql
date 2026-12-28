-- Rollback for deploy/sql/seo-uat-consolidated.sql
-- Target: PostgreSQL 15, database rnosaidb, host port 5433. Do not run on port 5432.

DROP INDEX IF EXISTS idx_seo_agent_issues_site_status;

DROP INDEX IF EXISTS seo_aeo.uq_seo_rank_kw_customer_phrase_market_device;
ALTER TABLE seo_aeo.seo_rank_tracked_keywords DROP COLUMN IF EXISTS device;
ALTER TABLE seo_aeo.seo_rank_tracked_keywords DROP COLUMN IF EXISTS market;
ALTER TABLE seo_aeo.seo_rank_tracked_keywords
  ADD CONSTRAINT seo_rank_tracked_keywords_customer_id_phrase_locale_key UNIQUE (customer_id, phrase, locale);

ALTER TABLE seo_aeo.seo_rank_snapshots DROP COLUMN IF EXISTS device;
ALTER TABLE seo_aeo.seo_rank_snapshots DROP COLUMN IF EXISTS market;

ALTER TABLE seo_aeo.seo_technical_issues DROP COLUMN IF EXISTS last_checked_at;

ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS http_status;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS resolved_at;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS last_checked_at;
