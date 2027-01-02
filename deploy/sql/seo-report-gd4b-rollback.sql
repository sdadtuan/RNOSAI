-- Rollback for deploy/sql/seo-report-gd4b.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Apply after gd4d and gd4c rollbacks.

BEGIN;

DROP TABLE IF EXISTS seo_report_period_snapshots;

COMMIT;
