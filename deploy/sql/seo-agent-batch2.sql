-- SEO agent batch 2. Additive. Apply after deploy/sql/seo-agent.sql.
-- One site row is the project. url_pattern stays null until someone sets it.

BEGIN;

ALTER TABLE seo_agent_sites
  ADD COLUMN IF NOT EXISTS url_pattern TEXT;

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

COMMIT;
