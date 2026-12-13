BEGIN;

DROP INDEX IF EXISTS idx_seo_agent_test_runs_site;
DROP TABLE IF EXISTS seo_agent_test_runs;
DROP INDEX IF EXISTS uq_seo_agent_sites_client_domain;
DROP INDEX IF EXISTS seo_aeo.uq_seo_projects_customer_name;
ALTER TABLE seo_agent_sites DROP COLUMN IF EXISTS url_pattern;
ALTER TABLE seo_agent_sites DROP COLUMN IF EXISTS receive_channel;
ALTER TABLE seo_agent_sites DROP COLUMN IF EXISTS seo_project_id;
-- project_id backfill is not reversed: a site id used as the spend scope stays.

COMMIT;
