-- SEO UAT batch 1. Partial unique index against duplicate live SEO workflows.
-- DO NOT APPLY until the owner reviews deploy/sql/seo-agent-uat-batch1-duplicate-precheck.sql
-- and approves cleanup. This file does not UPDATE, DELETE, or archive rows.
-- Target: PostgreSQL 15, database rnosaidb, host port 5433. Do not run on port 5432.

-- Precheck must return zero duplicate groups before this index can be created.
-- CREATE UNIQUE INDEX will fail while live duplicates remain.

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_workflows_seo_live_site_template
  ON automation_workflows (
    (definition_json->>'site_id'),
    (definition_json->>'template_code')
  )
  WHERE COALESCE(definition_json->>'seo_agent', '') IN ('true', 't')
    AND status <> 'archived'
    AND definition_json->>'site_id' IS NOT NULL
    AND definition_json->>'template_code' IS NOT NULL;
