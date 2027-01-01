-- Rollback for deploy/sql/seo-report-gd1c.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_ga4_channel_daily;
DROP TABLE IF EXISTS seo_ga4_property_daily;

COMMIT;
