BEGIN;

ALTER TABLE seo_agent_sites DROP COLUMN IF EXISTS sitemap_hosts;
ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS fetch_error;
ALTER TABLE seo_agent_pages DROP COLUMN IF EXISTS redirect_to;

COMMIT;
