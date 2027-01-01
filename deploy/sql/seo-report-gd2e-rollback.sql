-- Rollback for deploy/sql/seo-report-gd2e.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

ALTER TABLE seo_agent_rank_history DROP COLUMN IF EXISTS depth_used;
DROP TABLE IF EXISTS seo_trends_snapshots;

COMMIT;
