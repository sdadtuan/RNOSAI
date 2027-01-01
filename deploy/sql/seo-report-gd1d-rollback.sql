-- Rollback for deploy/sql/seo-report-gd1d.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DROP TABLE IF EXISTS seo_agent_page_content_stats;

DROP INDEX IF EXISTS seo_aeo.idx_seo_cwv_customer_device;

ALTER TABLE seo_aeo.seo_cwv_snapshots DROP COLUMN IF EXISTS field_available;
ALTER TABLE seo_aeo.seo_cwv_snapshots DROP COLUMN IF EXISTS field_cls;
ALTER TABLE seo_aeo.seo_cwv_snapshots DROP COLUMN IF EXISTS field_inp_ms;
ALTER TABLE seo_aeo.seo_cwv_snapshots DROP COLUMN IF EXISTS field_lcp_ms;
ALTER TABLE seo_aeo.seo_cwv_snapshots DROP COLUMN IF EXISTS device;

COMMIT;
