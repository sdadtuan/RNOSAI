-- Rollback for deploy/sql/seo-agent.sql. Drops only tables this migration created.
-- Restores the node_type and provider checks from before the SEO agent.
-- Does not change automation_workflows rows.

BEGIN;

DROP TABLE IF EXISTS seo_agent_item_events;
DROP TABLE IF EXISTS seo_agent_items;
DROP TABLE IF EXISTS seo_agent_reports;
DROP TABLE IF EXISTS seo_agent_rank_history;
DROP TABLE IF EXISTS seo_agent_rank_keywords;
DROP TABLE IF EXISTS seo_agent_geo_results;
DROP TABLE IF EXISTS seo_agent_geo_prompts;
DROP TABLE IF EXISTS seo_agent_entity_profiles;
DROP TABLE IF EXISTS seo_agent_keyword_clusters;
DROP TABLE IF EXISTS seo_agent_embeddings;
DROP TABLE IF EXISTS seo_agent_keyword_metrics;
DROP TABLE IF EXISTS seo_agent_seed_keywords;
DROP TABLE IF EXISTS seo_agent_page_metrics;
DROP TABLE IF EXISTS seo_agent_issues;
DROP TABLE IF EXISTS seo_agent_audits;
DROP TABLE IF EXISTS seo_agent_pages;
DROP TABLE IF EXISTS seo_agent_sites;

ALTER TABLE automation_workflow_nodes DROP CONSTRAINT IF EXISTS automation_workflow_nodes_node_type_check;
ALTER TABLE automation_workflow_nodes
  ADD CONSTRAINT automation_workflow_nodes_node_type_check
  CHECK (node_type IN (
    'trigger', 'condition', 'delay', 'assign_task', 'send_message',
    'update_field', 'create_opportunity', 'create_ticket',
    'ai_score', 'ai_summarize', 'webhook', 'approval'
  ));

ALTER TABLE automation_budget_caps DROP CONSTRAINT IF EXISTS automation_budget_caps_provider_check;
ALTER TABLE automation_budget_caps
  ADD CONSTRAINT automation_budget_caps_provider_check
  CHECK (provider IN (
    'openai', 'gemini', 'perplexity', 'dataforseo', 'pagespeed', 'other', 'all'
  ));

COMMIT;
