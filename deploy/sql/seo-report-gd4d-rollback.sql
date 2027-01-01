-- Rollback for deploy/sql/seo-report-gd4d.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_content_acceptance_checks;

COMMIT;
