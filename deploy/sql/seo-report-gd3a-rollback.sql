-- Rollback for deploy/sql/seo-report-gd3a.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_gsc_ai_daily;

COMMIT;
