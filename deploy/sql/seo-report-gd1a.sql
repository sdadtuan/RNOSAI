-- SEO report GĐ1-A. Additive only. Manual inputs and source status for the monthly report.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_report_manual_inputs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period            TEXT NOT NULL,
  input_type        TEXT NOT NULL,
  value_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  file_name         TEXT,
  note              TEXT NOT NULL DEFAULT '',
  entered_by        TEXT NOT NULL,
  entered_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by        TEXT NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_status   TEXT NOT NULL DEFAULT 'pending',
  approved_by       TEXT,
  approved_at       TIMESTAMPTZ,
  CONSTRAINT seo_report_manual_inputs_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_report_manual_inputs_approval_chk CHECK (approval_status IN ('pending', 'approved', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_seo_report_manual_inputs_customer_period
  ON seo_report_manual_inputs (customer_id, period, input_type);

CREATE TABLE IF NOT EXISTS seo_report_source_status (
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period            TEXT NOT NULL,
  source            TEXT NOT NULL,
  status            TEXT NOT NULL,
  reason            TEXT NOT NULL DEFAULT '',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (customer_id, period, source),
  CONSTRAINT seo_report_source_status_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_report_source_status_status_chk CHECK (
    status IN ('ok', 'chưa đồng bộ', 'chưa nhập', 'lỗi nguồn', 'vượt hạn mức', 'tắt cờ')
  )
);

COMMIT;
