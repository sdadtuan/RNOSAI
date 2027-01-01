-- Rollback for deploy/sql/seo-report-gd2b.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_backlink_snapshots;

COMMIT;
