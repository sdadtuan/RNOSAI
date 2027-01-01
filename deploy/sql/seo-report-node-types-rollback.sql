-- Rollback for deploy/sql/seo-report-node-types.sql
-- Restores the node_type CHECK from deploy/sql/seo-agent.sql.
-- Guard: if any workflow node already uses one of the added types, the old CHECK would fail.
-- In that case keep the widened CHECK and raise a NOTICE instead of failing.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

DO $$
DECLARE
  constraint_name text;
  used_count bigint;
BEGIN
  SELECT count(*) INTO used_count
    FROM automation_workflow_nodes
   WHERE node_type IN ('seo_index_coverage', 'seo_competitor_links', 'seo_trends',
                       'seo_ai_overview_check', 'seo_gsc_ai_pull');
  IF used_count > 0 THEN
    RAISE NOTICE 'seo-report-node-types rollback skipped: % workflow node(s) use the added node types; widened CHECK kept', used_count;
    RETURN;
  END IF;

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

  ALTER TABLE automation_workflow_nodes
    ADD CONSTRAINT automation_workflow_nodes_node_type_check
    CHECK (node_type IN (
      'trigger', 'condition', 'delay', 'assign_task', 'send_message',
      'update_field', 'create_opportunity', 'create_ticket',
      'ai_score', 'ai_summarize', 'webhook', 'approval',
      'seo_site_crawl', 'seo_pagespeed', 'seo_gsc_pull', 'seo_geo_visibility',
      'seo_onpage_audit', 'seo_geo_onsite', 'seo_keyword_research', 'seo_content_brief',
      'seo_schema_proposal', 'seo_internal_links', 'seo_rank_tracking', 'seo_weekly_report'
    ));
END $$;

COMMIT;
