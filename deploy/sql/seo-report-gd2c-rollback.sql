-- Rollback for deploy/sql/seo-report-gd2c.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_competitor_traffic_snapshots;
DROP TABLE IF EXISTS seo_keyword_gap;

COMMIT;
