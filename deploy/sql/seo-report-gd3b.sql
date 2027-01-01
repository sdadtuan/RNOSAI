-- SEO report GĐ3-B. Additive only. AI Overview checks from SERP or approved screenshots.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires crm_customers, seo_agent_sites, and seo_report_manual_inputs.
-- GĐ1 and GĐ2 SQL must already be applied on the deploy target.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_ai_overview_checks (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id              BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id                  UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  period                   TEXT NOT NULL,
  query                    TEXT NOT NULL,
  checked_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  has_ai_overview          BOOLEAN NOT NULL,
  brand_mentioned          BOOLEAN,
  brand_cited              BOOLEAN,
  competitors_mentioned    JSONB NOT NULL DEFAULT '[]'::jsonb,
  cited_urls               TEXT[] NOT NULL DEFAULT '{}',
  cited_domains            TEXT[] NOT NULL DEFAULT '{}',
  location_code            INT,
  language_code            TEXT,
  device                   TEXT,
  source                   TEXT NOT NULL,
  manual_input_id          UUID REFERENCES seo_report_manual_inputs (id) ON DELETE SET NULL,
  entered_by               TEXT,
  entered_at               TIMESTAMPTZ,
  cost_usd                 NUMERIC(12, 6),
  CONSTRAINT seo_ai_overview_checks_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_ai_overview_checks_source_chk CHECK (source IN ('serp', 'screenshot')),
  CONSTRAINT seo_ai_overview_checks_query_chk CHECK (query <> ''),
  CONSTRAINT seo_ai_overview_checks_screenshot_chk CHECK (
    (source = 'serp' AND manual_input_id IS NULL)
    OR (source = 'screenshot' AND manual_input_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS seo_ai_overview_checks_serp_uq
  ON seo_ai_overview_checks (site_id, period, query)
  WHERE source = 'serp';

CREATE UNIQUE INDEX IF NOT EXISTS seo_ai_overview_checks_screenshot_uq
  ON seo_ai_overview_checks (manual_input_id)
  WHERE source = 'screenshot' AND manual_input_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_seo_ai_overview_checks_customer_period
  ON seo_ai_overview_checks (customer_id, period);

CREATE INDEX IF NOT EXISTS idx_seo_ai_overview_checks_site_period
  ON seo_ai_overview_checks (site_id, period);

COMMIT;
