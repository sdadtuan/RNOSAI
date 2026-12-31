-- SEO report GĐ1-B. Additive only. GSC sitemap snapshots, URL inspections, resumable jobs.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_gsc_sitemap_snapshots (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id         BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id             UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  sitemap_path        TEXT NOT NULL,
  last_submitted      TIMESTAMPTZ,
  last_downloaded     TIMESTAMPTZ,
  is_pending          BOOLEAN,
  is_sitemaps_index   BOOLEAN,
  errors              INT,
  warnings            INT,
  submitted_urls      INT,
  fetched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seo_gsc_sitemap_snapshots_site
  ON seo_gsc_sitemap_snapshots (site_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS seo_gsc_url_inspections (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id         BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id             UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  url                 TEXT NOT NULL,
  inspected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verdict             TEXT,
  coverage_state      TEXT,
  indexing_state      TEXT,
  robots_txt_state    TEXT,
  page_fetch_state    TEXT,
  google_canonical    TEXT,
  user_canonical      TEXT,
  last_crawl_time     TIMESTAMPTZ,
  crawled_as          TEXT,
  sitemap_urls        TEXT[] NOT NULL DEFAULT '{}',
  indexed             BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_seo_gsc_url_inspections_site_time
  ON seo_gsc_url_inspections (site_id, inspected_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_gsc_url_inspections_site_url_day
  ON seo_gsc_url_inspections (site_id, url, ((inspected_at AT TIME ZONE 'Asia/Saigon')::date));

CREATE TABLE IF NOT EXISTS seo_gsc_inspection_jobs (
  site_id             UUID PRIMARY KEY REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  customer_id         BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period              TEXT NOT NULL,
  urls                JSONB NOT NULL DEFAULT '[]'::jsonb,
  next_index          INT NOT NULL DEFAULT 0,
  used_on_quota_date  INT NOT NULL DEFAULT 0,
  quota_date          DATE,
  status              TEXT NOT NULL DEFAULT 'pending',
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_gsc_inspection_jobs_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_gsc_inspection_jobs_status_chk CHECK (status IN ('pending', 'running', 'paused_quota', 'done', 'error'))
);

COMMIT;
