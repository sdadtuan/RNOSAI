-- Rollback for deploy/sql/seo-agent-uat-batch1.sql. Drops the unused unique index only.

DROP INDEX IF EXISTS uq_automation_workflows_seo_live_site_template;
