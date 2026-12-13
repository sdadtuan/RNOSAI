-- SEO agent batch 3. Additive. Apply after deploy/sql/seo-agent-batch2.sql.
-- Stores crawl, audit, metric, GSC, GEO, rank, keyword, brief, schema, and link rows.
-- Does not delete or merge existing rows and does not activate workflows.

BEGIN;

ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS is_key BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS schema_types TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE seo_agent_pages ADD COLUMN IF NOT EXISTS hreflang JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE seo_agent_audits ADD COLUMN IF NOT EXISTS run_id TEXT;
ALTER TABLE seo_agent_audits ADD COLUMN IF NOT EXISTS execution_id UUID;
ALTER TABLE seo_agent_audits ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;

ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS fingerprint TEXT;
ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS is_new BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_seo_agent_issues_site_fp ON seo_agent_issues (site_id, fingerprint);

ALTER TABLE seo_agent_page_metrics ADD COLUMN IF NOT EXISTS crux_lcp_p75_ms INT;
ALTER TABLE seo_agent_page_metrics ADD COLUMN IF NOT EXISTS crux_inp_p75_ms INT;
ALTER TABLE seo_agent_page_metrics ADD COLUMN IF NOT EXISTS crux_cls_p75 NUMERIC(8, 4);
ALTER TABLE seo_agent_page_metrics ADD COLUMN IF NOT EXISTS crux_available BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE seo_agent_geo_results ADD COLUMN IF NOT EXISTS sentiment TEXT;
ALTER TABLE seo_agent_geo_results ADD COLUMN IF NOT EXISTS citation_titles TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE seo_agent_geo_results ADD COLUMN IF NOT EXISTS web_search_used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE seo_agent_geo_results ADD COLUMN IF NOT EXISTS error TEXT;

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
   WHERE nsp.nspname = 'public'
     AND rel.relname = 'seo_agent_geo_results'
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%sentiment%';
  IF constraint_name IS NULL THEN
    ALTER TABLE seo_agent_geo_results
      ADD CONSTRAINT seo_agent_geo_results_sentiment_check
      CHECK (sentiment IS NULL OR sentiment IN ('positive', 'neutral', 'negative'));
  END IF;
END $$;

ALTER TABLE seo_agent_rank_history ADD COLUMN IF NOT EXISTS device TEXT;
ALTER TABLE seo_agent_rank_history ADD COLUMN IF NOT EXISTS target_match BOOLEAN;
ALTER TABLE seo_agent_rank_history ADD COLUMN IF NOT EXISTS top10 JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE seo_agent_rank_history ADD COLUMN IF NOT EXISTS serp_features TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE seo_agent_embeddings ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE seo_agent_keyword_clusters ADD COLUMN IF NOT EXISTS brief_id UUID;

CREATE TABLE IF NOT EXISTS seo_agent_gsc_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  day DATE NOT NULL,
  clicks INT NOT NULL DEFAULT 0,
  impressions INT NOT NULL DEFAULT 0,
  ctr NUMERIC(8, 5),
  position NUMERIC(8, 2),
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, day)
);

CREATE TABLE IF NOT EXISTS seo_agent_gsc_queries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  window_start DATE NOT NULL,
  window_end DATE NOT NULL,
  query TEXT NOT NULL,
  page TEXT NOT NULL,
  clicks INT NOT NULL DEFAULT 0,
  impressions INT NOT NULL DEFAULT 0,
  ctr NUMERIC(8, 5),
  position NUMERIC(8, 2),
  UNIQUE (site_id, window_end, query, page)
);

CREATE TABLE IF NOT EXISTS seo_agent_content_briefs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  cluster_id UUID REFERENCES seo_agent_keyword_clusters (id) ON DELETE SET NULL,
  run_id TEXT NOT NULL,
  brief_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  draft_md TEXT,
  serp_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'draft_ready')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_schema_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  schema_type TEXT NOT NULL,
  jsonld JSONB NOT NULL,
  validation JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_internal_link_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  source_url TEXT NOT NULL,
  anchor_text TEXT,
  relevance NUMERIC(5, 4),
  selected BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, run_id, target_url, source_url)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_geo_results_run
  ON seo_agent_geo_results (site_id, run_id, engine, prompt_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_clusters_run
  ON seo_agent_keyword_clusters (site_id, run_id, cluster_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_schema_run
  ON seo_agent_schema_proposals (site_id, run_id, schema_type);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_agent_briefs_run
  ON seo_agent_content_briefs (site_id, run_id);

COMMIT;
