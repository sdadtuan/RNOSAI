-- SEO report GĐ2-E. Additive only. Trends snapshots and rank depth used.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- depth_used stays unused until SEO_RANK_DEPTH_100_ENABLED is on.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_trends_snapshots (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id           BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period                TEXT NOT NULL,
  keywords              TEXT[] NOT NULL,
  series_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  compare_period_label  TEXT NOT NULL,
  compare_from          DATE,
  compare_to            DATE,
  region                TEXT NOT NULL DEFAULT 'VN',
  source                TEXT NOT NULL,
  manual_input_id       UUID REFERENCES seo_report_manual_inputs (id) ON DELETE SET NULL,
  fetched_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_trends_snapshots_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_trends_snapshots_source_chk CHECK (source IN ('dataforseo', 'csv')),
  CONSTRAINT seo_trends_snapshots_compare_chk CHECK (length(btrim(compare_period_label)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_seo_trends_snapshots_customer_period
  ON seo_trends_snapshots (customer_id, period, fetched_at DESC);

ALTER TABLE seo_agent_rank_history ADD COLUMN IF NOT EXISTS depth_used INT;

COMMIT;
