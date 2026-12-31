-- SEO report GĐ1-B2. Additive only. Sitemap XML URL list for inspection.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_gsc_sitemap_urls (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  sitemap_url   TEXT NOT NULL,
  url           TEXT NOT NULL,
  lastmod       TEXT,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_gsc_sitemap_urls_site_url_fetch
  ON seo_gsc_sitemap_urls (site_id, url, fetched_at);

CREATE INDEX IF NOT EXISTS idx_seo_gsc_sitemap_urls_site_fetch
  ON seo_gsc_sitemap_urls (site_id, fetched_at DESC);

COMMIT;
