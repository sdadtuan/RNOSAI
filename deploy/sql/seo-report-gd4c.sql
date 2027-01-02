-- SEO report GĐ4-C in the prompt file map is the reconciliation table (phase GĐ4-D writes rows).
-- Additive only.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires seo_report_period_snapshots from seo-report-gd4b.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_report_reconciliation_results (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id   UUID NOT NULL REFERENCES seo_report_period_snapshots (id) ON DELETE CASCADE,
  rule_code     TEXT NOT NULL,
  level         TEXT NOT NULL,
  passed        BOOLEAN NOT NULL,
  message       TEXT NOT NULL,
  details_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  checked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT seo_report_reconciliation_results_rule_chk CHECK (rule_code ~ '^CL([1-9]|1[0-6])$'),
  CONSTRAINT seo_report_reconciliation_results_level_chk CHECK (level IN ('block', 'warn')),
  CONSTRAINT seo_report_reconciliation_results_snapshot_rule_uq UNIQUE (snapshot_id, rule_code)
);

CREATE INDEX IF NOT EXISTS idx_seo_report_reconciliation_results_snapshot
  ON seo_report_reconciliation_results (snapshot_id, rule_code);

COMMIT;
