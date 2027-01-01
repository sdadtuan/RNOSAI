-- SEO report. Widen automation_workflow_nodes node_type CHECK for SEO report workflows.
-- Adds node types used by code but missing from deploy/sql/seo-agent.sql:
--   seo_index_coverage (WF16, GD1), seo_competitor_links (WF17, GD2), seo_trends (WF20, GD2),
--   seo_ai_overview_check (WF18, GD3), seo_gsc_ai_pull (WF21, GD3).
-- Additive: only allows more values. Does not UPDATE/DELETE rows. Safe to run before GD2/GD3 code.
-- Idempotent: re-running drops and re-adds the same constraint.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Do not run on production unless the owner says OK.

BEGIN;

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     WHERE nsp.nspname = 'public'
       AND rel.relname = 'automation_workflow_nodes'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%node_type%'
  LOOP
    EXECUTE format('ALTER TABLE automation_workflow_nodes DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE automation_workflow_nodes
  ADD CONSTRAINT automation_workflow_nodes_node_type_check
  CHECK (node_type IN (
    'trigger', 'condition', 'delay', 'assign_task', 'send_message',
    'update_field', 'create_opportunity', 'create_ticket',
    'ai_score', 'ai_summarize', 'webhook', 'approval',
    'seo_site_crawl', 'seo_pagespeed', 'seo_gsc_pull', 'seo_geo_visibility',
    'seo_onpage_audit', 'seo_geo_onsite', 'seo_keyword_research', 'seo_content_brief',
    'seo_schema_proposal', 'seo_internal_links', 'seo_rank_tracking', 'seo_weekly_report',
    'seo_index_coverage', 'seo_competitor_links', 'seo_trends',
    'seo_ai_overview_check', 'seo_gsc_ai_pull'
  ));

COMMIT;
