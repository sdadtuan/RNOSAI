-- Read-only. Run before seo-agent-batch3.sql. Lists counts and duplicate pages.
-- New tables are queried only when they already exist.

SELECT 'seo_agent_pages' AS table_name, COUNT(*) AS n FROM seo_agent_pages
UNION ALL
SELECT 'seo_agent_audits', COUNT(*) FROM seo_agent_audits
UNION ALL
SELECT 'seo_agent_issues', COUNT(*) FROM seo_agent_issues
UNION ALL
SELECT 'seo_agent_page_metrics', COUNT(*) FROM seo_agent_page_metrics
UNION ALL
SELECT 'seo_agent_geo_results', COUNT(*) FROM seo_agent_geo_results
UNION ALL
SELECT 'seo_agent_rank_history', COUNT(*) FROM seo_agent_rank_history
UNION ALL
SELECT 'seo_agent_embeddings', COUNT(*) FROM seo_agent_embeddings
UNION ALL
SELECT 'seo_agent_keyword_clusters', COUNT(*) FROM seo_agent_keyword_clusters;

SELECT site_id, url, COUNT(*) AS n, array_agg(id) AS ids
  FROM seo_agent_pages
 GROUP BY site_id, url
HAVING COUNT(*) > 1;

SELECT CASE
         WHEN to_regclass('public.seo_agent_gsc_daily') IS NULL THEN NULL
         ELSE query_to_xml('SELECT COUNT(*) AS n FROM seo_agent_gsc_daily', true, false, '')
       END AS gsc_daily_count;

SELECT CASE
         WHEN to_regclass('public.seo_agent_gsc_queries') IS NULL THEN NULL
         ELSE query_to_xml('SELECT COUNT(*) AS n FROM seo_agent_gsc_queries', true, false, '')
       END AS gsc_queries_count;

SELECT CASE
         WHEN to_regclass('public.seo_agent_content_briefs') IS NULL THEN NULL
         ELSE query_to_xml('SELECT COUNT(*) AS n FROM seo_agent_content_briefs', true, false, '')
       END AS briefs_count;

SELECT CASE
         WHEN to_regclass('public.seo_agent_schema_proposals') IS NULL THEN NULL
         ELSE query_to_xml('SELECT COUNT(*) AS n FROM seo_agent_schema_proposals', true, false, '')
       END AS schema_count;

SELECT CASE
         WHEN to_regclass('public.seo_agent_internal_link_suggestions') IS NULL THEN NULL
         ELSE query_to_xml('SELECT COUNT(*) AS n FROM seo_agent_internal_link_suggestions', true, false, '')
       END AS links_count;
