-- SEO report GĐ1-D. Additive only. PSI desktop, CWV field, HTTPS from crawl.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

ALTER TABLE seo_aeo.seo_cwv_snapshots
  ADD COLUMN IF NOT EXISTS device TEXT NOT NULL DEFAULT 'mobile';

ALTER TABLE seo_aeo.seo_cwv_snapshots
  ADD COLUMN IF NOT EXISTS field_lcp_ms REAL;

ALTER TABLE seo_aeo.seo_cwv_snapshots
  ADD COLUMN IF NOT EXISTS field_inp_ms REAL;

ALTER TABLE seo_aeo.seo_cwv_snapshots
  ADD COLUMN IF NOT EXISTS field_cls REAL;

ALTER TABLE seo_aeo.seo_cwv_snapshots
  ADD COLUMN IF NOT EXISTS field_available BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_seo_cwv_customer_device
  ON seo_aeo.seo_cwv_snapshots (customer_id, device, checked_at DESC);

CREATE TABLE IF NOT EXISTS seo_agent_page_content_stats (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  https       BOOLEAN,
  redirect_to TEXT,
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, url)
);

CREATE INDEX IF NOT EXISTS idx_seo_agent_page_content_stats_site
  ON seo_agent_page_content_stats (site_id);

COMMIT;
