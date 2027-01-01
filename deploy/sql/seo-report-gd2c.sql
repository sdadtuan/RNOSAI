-- SEO report GĐ2-C. Additive only. Keyword gap and estimated traffic.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_keyword_gap (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id          BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id              UUID REFERENCES seo_agent_sites (id) ON DELETE SET NULL,
  period               TEXT NOT NULL,
  keyword              TEXT NOT NULL,
  client_rank          INT,
  competitor_domain    TEXT NOT NULL,
  competitor_position  INT NOT NULL,
  rank_check_date      DATE NOT NULL,
  source               TEXT NOT NULL DEFAULT 'rank_top10',
  computed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_keyword_gap_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_keyword_gap_uq UNIQUE (customer_id, period, keyword, competitor_domain)
);

CREATE INDEX IF NOT EXISTS idx_seo_keyword_gap_customer_period
  ON seo_keyword_gap (customer_id, period);

CREATE TABLE IF NOT EXISTS seo_competitor_traffic_snapshots (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period             TEXT NOT NULL,
  domain             TEXT NOT NULL,
  estimated_traffic  NUMERIC(14, 4),
  source             TEXT NOT NULL DEFAULT 'dataforseo_labs',
  fetched_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_competitor_traffic_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_competitor_traffic_uq UNIQUE (customer_id, period, domain, source)
);

CREATE INDEX IF NOT EXISTS idx_seo_competitor_traffic_customer_period
  ON seo_competitor_traffic_snapshots (customer_id, period);

COMMIT;
