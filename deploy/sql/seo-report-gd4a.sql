-- SEO report GĐ4-A. Additive only. Monthly report periods.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires crm_customers. GĐ1, GĐ2, GĐ3 SQL and seo-report-node-types.sql must already be applied on the deploy target.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_report_periods (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period        TEXT NOT NULL,
  period_kind   TEXT NOT NULL DEFAULT 'month',
  period_start  DATE NOT NULL,
  period_end    DATE NOT NULL,
  timezone      TEXT NOT NULL DEFAULT 'Asia/Saigon',
  status        TEXT NOT NULL DEFAULT 'open',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_report_periods_period_chk CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT seo_report_periods_kind_chk CHECK (period_kind IN ('month')),
  CONSTRAINT seo_report_periods_range_chk CHECK (period_end >= period_start),
  CONSTRAINT seo_report_periods_status_chk CHECK (status IN ('open', 'closed')),
  CONSTRAINT seo_report_periods_customer_period_uq UNIQUE (customer_id, period)
);

CREATE INDEX IF NOT EXISTS idx_seo_report_periods_customer
  ON seo_report_periods (customer_id, period);

COMMIT;
