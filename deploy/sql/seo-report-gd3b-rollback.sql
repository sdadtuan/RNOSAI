-- Rollback for deploy/sql/seo-report-gd3b.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_ai_overview_checks;

COMMIT;
