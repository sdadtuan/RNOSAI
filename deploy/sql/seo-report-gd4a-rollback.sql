-- Rollback for deploy/sql/seo-report-gd4a.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Apply after gd4d, gd4c, and gd4b rollbacks.

BEGIN;

DROP TABLE IF EXISTS seo_report_periods;

COMMIT;
