-- Rollback for deploy/sql/seo-report-gd1a.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_report_source_status;
DROP TABLE IF EXISTS seo_report_manual_inputs;

COMMIT;
