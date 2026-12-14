-- SEO agent batch 5. Additive. Apply after deploy/sql/seo-agent-batch4.sql.
-- Crawl redirects and fetch errors. Extra sitemap hosts the owner stored for a site.

BEGIN;

ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS redirect_to TEXT;
ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS fetch_error TEXT;

-- Hosts allowed for child sitemaps besides the site's registrable domain.
ALTER TABLE seo_agent_sites ADD COLUMN IF NOT EXISTS sitemap_hosts TEXT[] NOT NULL DEFAULT '{}';

COMMIT;
