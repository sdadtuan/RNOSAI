-- Rollback for deploy/sql/seo-report-gd1e.sql
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

ALTER TABLE seo_aeo.seo_content DROP COLUMN IF EXISTS published_url;

DROP TABLE IF EXISTS seo_content_period_plans;

ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS quality_score;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS page_type;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS schema_types;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS word_count;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS meta_desc_length;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS title_length;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS faq_count;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS external_links;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS internal_links;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS images_missing_alt;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS image_count;
ALTER TABLE seo_agent_page_content_stats DROP COLUMN IF EXISTS h2_count;

COMMIT;
