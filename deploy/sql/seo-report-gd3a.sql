-- SEO report GĐ3-A. Additive only. GSC generative AI daily rows.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires crm_customers and seo_agent_sites.
-- GĐ1 and GĐ2 SQL must already be applied on the deploy target.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_gsc_ai_daily (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  stat_date     DATE NOT NULL,
  scope_level   TEXT NOT NULL,
  page          TEXT,
  clicks        INT,
  impressions   INT,
  ctr           NUMERIC(12, 8),
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_gsc_ai_daily_scope_chk CHECK (scope_level IN ('site', 'page')),
  CONSTRAINT seo_gsc_ai_daily_page_chk CHECK (
    (scope_level = 'site' AND page IS NULL)
    OR (scope_level = 'page' AND page IS NOT NULL AND page <> '')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS seo_gsc_ai_daily_uq
  ON seo_gsc_ai_daily (site_id, stat_date, scope_level, COALESCE(page, ''));

CREATE INDEX IF NOT EXISTS idx_seo_gsc_ai_daily_customer_date
  ON seo_gsc_ai_daily (customer_id, stat_date);

CREATE INDEX IF NOT EXISTS idx_seo_gsc_ai_daily_site_date
  ON seo_gsc_ai_daily (site_id, stat_date);

COMMIT;
