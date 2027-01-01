-- SEO report GĐ2-B. Additive only. Monthly backlink snapshots.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires GĐ2-A, crm_customers, seo_agent_sites, seo_report_manual_inputs.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_backlink_snapshots (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id                 BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id                     UUID REFERENCES seo_agent_sites (id) ON DELETE SET NULL,
  period                      TEXT NOT NULL,
  domain                      TEXT NOT NULL,
  role                        TEXT NOT NULL,
  backlinks                   INT,
  referring_domains           INT,
  referring_domains_dofollow  INT,
  dofollow_ratio              NUMERIC(8, 5),
  domain_rank                 NUMERIC(12, 4),
  domain_rank_scale           TEXT,
  source                      TEXT NOT NULL,
  manual_input_id             UUID REFERENCES seo_report_manual_inputs (id) ON DELETE SET NULL,
  fetched_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_backlink_snapshots_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_backlink_snapshots_role_chk CHECK (role IN ('client', 'competitor')),
  CONSTRAINT seo_backlink_snapshots_source_chk CHECK (source IN ('dataforseo', 'ahrefs_csv', 'manual_csv')),
  CONSTRAINT seo_backlink_snapshots_uq UNIQUE (customer_id, period, domain, source)
);

CREATE INDEX IF NOT EXISTS idx_seo_backlink_snapshots_customer_period
  ON seo_backlink_snapshots (customer_id, period);

COMMIT;
