-- Rollback for deploy/sql/seo-report-gd1b.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_gsc_inspection_jobs;
DROP TABLE IF EXISTS seo_gsc_url_inspections;
DROP TABLE IF EXISTS seo_gsc_sitemap_snapshots;

COMMIT;
