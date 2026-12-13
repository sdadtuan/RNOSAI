-- SEO agent batch 2. Additive. Apply after deploy/sql/seo-agent.sql.
-- Run deploy/sql/seo-agent-batch2-precheck.sql first and resolve any listed rows by hand.
-- This file does not delete or merge duplicate sites.

BEGIN;

ALTER TABLE seo_agent_sites
  ADD COLUMN IF NOT EXISTS url_pattern TEXT;

ALTER TABLE seo_agent_sites
  ADD COLUMN IF NOT EXISTS receive_channel TEXT;

-- SERIAL id from seo_aeo.seo_projects. Not the UUID spend scope in project_id.
ALTER TABLE seo_agent_sites
  ADD COLUMN IF NOT EXISTS seo_project_id BIGINT;

-- project_id is the spend scope read by SeoAgentNodeRunner (execution.project_id).
-- It has no foreign key. Filling only NULL values with the site id gives old rows a
-- stable project scope without replacing a UUID that Excel or seo_projects already linked.
UPDATE seo_agent_sites
   SET project_id = id
 WHERE project_id IS NULL;

DO $$
DECLARE
  dup_list text;
BEGIN
  SELECT string_agg(format('%s | %s | %s', client_id, domain_key, n), E'\n')
    INTO dup_list
    FROM (
      SELECT client_id::text AS client_id,
             regexp_replace(lower(domain), '^www\.', '') AS domain_key,
             COUNT(*) AS n
        FROM seo_agent_sites
       WHERE client_id IS NOT NULL
       GROUP BY client_id, regexp_replace(lower(domain), '^www\.', '')
      HAVING COUNT(*) > 1
    ) dups;
  IF dup_list IS NOT NULL THEN
    RAISE EXCEPTION 'seo_agent_sites has duplicate (client_id, domain) rows. Resolve them before the unique index. %', dup_list;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_sites_client_domain
  ON seo_agent_sites (client_id, domain)
  WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS seo_agent_test_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  workflow_code TEXT NOT NULL,
  status        TEXT NOT NULL,
  message       TEXT NOT NULL DEFAULT '',
  result_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seo_agent_test_runs_site
  ON seo_agent_test_runs (site_id, created_at DESC);

DO $$
BEGIN
  IF to_regclass('seo_aeo.seo_projects') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_projects_customer_name ON seo_aeo.seo_projects (customer_id, lower(name))';
  END IF;
END $$;

COMMIT;
