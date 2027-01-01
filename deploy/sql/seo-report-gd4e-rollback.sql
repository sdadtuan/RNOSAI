-- Rollback for deploy/sql/seo-report-gd4e.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Apply before the gd4d rollback.

BEGIN;

DROP TRIGGER IF EXISTS seo_report_snapshot_guard_trg ON seo_report_period_snapshots;
DROP FUNCTION IF EXISTS seo_report_snapshot_guard();

COMMIT;
