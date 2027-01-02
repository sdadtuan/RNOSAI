-- SEO report GĐ4-B. Additive only. Period snapshots and approval versions.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires seo_report_periods from seo-report-gd4a.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_report_period_snapshots (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period           TEXT NOT NULL,
  version          INT NOT NULL,
  schema_version   INT NOT NULL,
  data_json        JSONB NOT NULL,
  data_hash        TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'draft',
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by     TEXT,
  submitted_at     TIMESTAMPTZ,
  approved_by      TEXT,
  approved_at      TIMESTAMPTZ,
  rejected_by      TEXT,
  rejected_at      TIMESTAMPTZ,
  reject_reason    TEXT,
  withdrawn_by     TEXT,
  withdrawn_at     TIMESTAMPTZ,
  withdraw_reason  TEXT,
  CONSTRAINT seo_report_period_snapshots_period_chk CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT seo_report_period_snapshots_version_chk CHECK (version >= 1),
  CONSTRAINT seo_report_period_snapshots_status_chk CHECK (
    status IN ('draft', 'pending_approval', 'approved', 'rejected', 'superseded')
  ),
  CONSTRAINT seo_report_period_snapshots_customer_period_version_uq UNIQUE (customer_id, period, version)
);

CREATE INDEX IF NOT EXISTS idx_seo_report_period_snapshots_customer_period
  ON seo_report_period_snapshots (customer_id, period, version DESC);

CREATE UNIQUE INDEX IF NOT EXISTS seo_report_period_snapshots_one_approved_uq
  ON seo_report_period_snapshots (customer_id, period)
  WHERE status = 'approved';

COMMIT;
