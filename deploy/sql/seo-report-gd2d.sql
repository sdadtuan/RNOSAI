-- SEO report GĐ2-D. Additive only. Keyword to URL mapping by period.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_keyword_url_map (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id            UUID REFERENCES seo_agent_sites (id) ON DELETE SET NULL,
  period             TEXT NOT NULL,
  keyword            TEXT NOT NULL,
  cluster_key        TEXT,
  target_url         TEXT,
  suggested_url      TEXT,
  suggestion_source  TEXT NOT NULL DEFAULT 'manual',
  status             TEXT NOT NULL DEFAULT 'suggested',
  confirmed_by       TEXT,
  confirmed_at       TIMESTAMPTZ,
  approved_by        TEXT,
  approved_at        TIMESTAMPTZ,
  entered_by         TEXT NOT NULL,
  entered_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by         TEXT NOT NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  copied_from_period TEXT,
  CONSTRAINT seo_keyword_url_map_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_keyword_url_map_source_chk CHECK (suggestion_source IN ('rank_target', 'gsc_query_page', 'cluster_target', 'manual')),
  CONSTRAINT seo_keyword_url_map_status_chk CHECK (status IN ('suggested', 'confirmed', 'approved', 'rejected', 'pending')),
  CONSTRAINT seo_keyword_url_map_uq UNIQUE (customer_id, period, keyword)
);

CREATE INDEX IF NOT EXISTS idx_seo_keyword_url_map_customer_period
  ON seo_keyword_url_map (customer_id, period, status);

COMMIT;
