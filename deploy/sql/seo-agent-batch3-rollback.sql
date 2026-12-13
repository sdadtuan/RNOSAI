BEGIN;

DROP INDEX IF EXISTS uq_seo_agent_briefs_run;
DROP INDEX IF EXISTS uq_seo_agent_schema_run;
DROP INDEX IF EXISTS uq_seo_agent_clusters_run;
DROP INDEX IF EXISTS uq_seo_agent_geo_results_run;

DROP TABLE IF EXISTS seo_agent_internal_link_suggestions;
DROP TABLE IF EXISTS seo_agent_schema_proposals;
DROP TABLE IF EXISTS seo_agent_content_briefs;
DROP TABLE IF EXISTS seo_agent_gsc_queries;
DROP TABLE IF EXISTS seo_agent_gsc_daily;

ALTER TABLE seo_agent_keyword_clusters DROP COLUMN IF EXISTS brief_id;
ALTER TABLE seo_agent_embeddings DROP COLUMN IF EXISTS content_hash;

ALTER TABLE seo_agent_rank_history DROP COLUMN IF EXISTS serp_features;
ALTER TABLE seo_agent_rank_history DROP COLUMN IF EXISTS top10;
ALTER TABLE seo_agent_rank_history DROP COLUMN IF EXISTS target_match;
ALTER TABLE seo_agent_rank_history DROP COLUMN IF EXISTS device;

ALTER TABLE seo_agent_geo_results DROP CONSTRAINT IF EXISTS seo_agent_geo_results_sentiment_check;
ALTER TABLE seo_agent_geo_results DROP COLUMN IF EXISTS error;
ALTER TABLE seo_agent_geo_results DROP COLUMN IF EXISTS web_search_used;
ALTER TABLE seo_agent_geo_results DROP COLUMN IF EXISTS citation_titles;
ALTER TABLE seo_agent_geo_results DROP COLUMN IF EXISTS sentiment;

ALTER TABLE seo_agent_page_metrics DROP COLUMN IF EXISTS crux_available;
ALTER TABLE seo_agent_page_metrics DROP COLUMN IF EXISTS crux_cls_p75;
ALTER TABLE seo_agent_page_metrics DROP COLUMN IF EXISTS crux_inp_p75_ms;
ALTER TABLE seo_agent_page_metrics DROP COLUMN IF EXISTS crux_lcp_p75_ms;

DROP INDEX IF EXISTS idx_seo_agent_issues_site_fp;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS is_new;
ALTER TABLE seo_agent_issues DROP COLUMN IF EXISTS fingerprint;

ALTER TABLE seo_agent_audits DROP COLUMN IF EXISTS finished_at;
ALTER TABLE seo_agent_audits DROP COLUMN IF EXISTS execution_id;
ALTER TABLE seo_agent_audits DROP COLUMN IF EXISTS run_id;

ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS hreflang;
ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS schema_types;
ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS content_hash;
ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS is_key;

COMMIT;
