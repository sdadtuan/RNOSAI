-- SEO/GEO agent. Additive only. Apply after deploy/sql/automation-engine-w1.sql
-- on PostgreSQL 15, database rnosaidb. Does not UPDATE or DELETE existing rows
-- and does not insert workflow or budget rows. Templates live in code and are
-- instantiated as status draft. The worker stays off until AUTOMATION_WORKER_ENABLED=true.
--
-- Expiry of agent items uses automation_settings.approval_ttl_hours (default 48
-- when that setting is absent). Edit it at /admin/automation/budget.

BEGIN;

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
   WHERE nsp.nspname = 'public'
     AND rel.relname = 'automation_workflow_nodes'
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%node_type%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE automation_workflow_nodes DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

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

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
   WHERE nsp.nspname = 'public'
     AND rel.relname = 'automation_budget_caps'
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%provider%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE automation_budget_caps DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE automation_budget_caps
  ADD CONSTRAINT automation_budget_caps_provider_check
  CHECK (provider IN (
    'openai', 'gemini', 'perplexity', 'dataforseo', 'pagespeed', 'gsc', 'other', 'all'
  ));

CREATE TABLE IF NOT EXISTS seo_agent_sites (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  client_id         UUID,
  project_id        UUID,
  project_name      TEXT NOT NULL DEFAULT '',
  domain            TEXT NOT NULL,
  base_url          TEXT NOT NULL,
  sitemap_url       TEXT,
  gsc_property      TEXT,
  industry          TEXT,
  language_code     TEXT NOT NULL DEFAULT 'vi',
  market_code       TEXT NOT NULL DEFAULT 'VN',
  brand_names       TEXT[] NOT NULL DEFAULT '{}',
  brand_domains     TEXT[] NOT NULL DEFAULT '{}',
  competitors       JSONB NOT NULL DEFAULT '[]'::jsonb,
  owner_authorized  BOOLEAN NOT NULL DEFAULT FALSE,
  max_urls          INT NOT NULL DEFAULT 500,
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (customer_id, domain)
);

CREATE INDEX IF NOT EXISTS idx_seo_agent_sites_client ON seo_agent_sites (client_id);
CREATE INDEX IF NOT EXISTS idx_seo_agent_sites_customer ON seo_agent_sites (customer_id);

CREATE TABLE IF NOT EXISTS seo_agent_pages (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  url           TEXT NOT NULL,
  status_code   INT,
  indexable     BOOLEAN,
  canonical     TEXT,
  title         TEXT,
  meta_desc     TEXT,
  h1            TEXT,
  h1_count      INT,
  word_count    INT,
  inlinks       INT,
  is_orphan     BOOLEAN NOT NULL DEFAULT FALSE,
  text_excerpt  TEXT,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, url)
);

CREATE TABLE IF NOT EXISTS seo_agent_audits (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  audit_type    TEXT NOT NULL,
  pages_checked INT,
  score         NUMERIC(5, 1),
  summary       JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_issues (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id    UUID REFERENCES seo_agent_audits (id) ON DELETE CASCADE,
  site_id     UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  url         TEXT,
  category    TEXT NOT NULL,
  code        TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  message     TEXT NOT NULL,
  suggestion  TEXT,
  source      TEXT NOT NULL DEFAULT 'rule',
  status      TEXT NOT NULL DEFAULT 'open',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_page_metrics (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  url           TEXT NOT NULL,
  strategy      TEXT NOT NULL DEFAULT 'mobile',
  perf_score    NUMERIC(5, 1),
  lcp_ms        INT,
  inp_ms        INT,
  cls           NUMERIC(8, 4),
  raw           JSONB NOT NULL DEFAULT '{}'::jsonb,
  measured_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_seed_keywords (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  industry    TEXT,
  keyword     TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'manual',
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, keyword)
);

CREATE TABLE IF NOT EXISTS seo_agent_keyword_metrics (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  keyword             TEXT NOT NULL,
  location_code       INT NOT NULL DEFAULT 2704,
  language_code       TEXT NOT NULL DEFAULT 'vi',
  search_volume       INT,
  keyword_difficulty  INT,
  source              TEXT NOT NULL DEFAULT 'dataforseo',
  fetched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (keyword, location_code, language_code)
);

CREATE TABLE IF NOT EXISTS seo_agent_embeddings (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('keyword', 'page')),
  ref_key       TEXT NOT NULL,
  model         TEXT NOT NULL DEFAULT 'text-embedding-3-small',
  dims          INT NOT NULL DEFAULT 256,
  embedding     JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (kind, ref_key, model, dims)
);

CREATE TABLE IF NOT EXISTS seo_agent_keyword_clusters (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id         UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  run_id          TEXT NOT NULL,
  cluster_key     TEXT NOT NULL,
  label           TEXT NOT NULL,
  intent          TEXT,
  main_keyword    TEXT NOT NULL,
  keyword_count   INT,
  keywords        JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_volume    INT,
  target_url      TEXT,
  action          TEXT,
  priority_score  NUMERIC(12, 1),
  method          TEXT,
  status          TEXT NOT NULL DEFAULT 'proposed',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_entity_profiles (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id           UUID NOT NULL UNIQUE REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  org_type          TEXT NOT NULL DEFAULT 'Organization',
  legal_name        TEXT,
  alternate_names   TEXT[] NOT NULL DEFAULT '{}',
  logo_url          TEXT,
  description       TEXT,
  telephone         TEXT,
  email             TEXT,
  street_address    TEXT,
  address_locality  TEXT,
  address_region    TEXT,
  postal_code       TEXT,
  address_country   TEXT NOT NULL DEFAULT 'VN',
  same_as           TEXT[] NOT NULL DEFAULT '{}',
  faq               JSONB NOT NULL DEFAULT '[]'::jsonb,
  faq_page_url      TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_geo_prompts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  industry     TEXT,
  intent       TEXT,
  prompt_text  TEXT NOT NULL,
  priority     INT NOT NULL DEFAULT 2,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (site_id, prompt_text)
);

CREATE TABLE IF NOT EXISTS seo_agent_geo_results (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id               UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  prompt_id             UUID REFERENCES seo_agent_geo_prompts (id) ON DELETE SET NULL,
  run_id                TEXT NOT NULL,
  engine                TEXT NOT NULL,
  brand_mentioned       BOOLEAN,
  brand_position        INT,
  own_domain_cited      BOOLEAN,
  citation_urls         TEXT[] NOT NULL DEFAULT '{}',
  citation_domains      TEXT[] NOT NULL DEFAULT '{}',
  competitors_mentioned TEXT[] NOT NULL DEFAULT '{}',
  answer_excerpt        TEXT,
  est_cost_usd          NUMERIC(10, 5),
  ran_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_rank_keywords (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id         UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  keyword         TEXT NOT NULL,
  target_url      TEXT,
  location_code   INT NOT NULL DEFAULT 2704,
  language_code   TEXT NOT NULL DEFAULT 'vi',
  device          TEXT NOT NULL DEFAULT 'desktop' CHECK (device IN ('desktop', 'mobile')),
  depth           INT NOT NULL DEFAULT 30,
  priority        INT NOT NULL DEFAULT 2,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, keyword, location_code, language_code, device)
);

CREATE TABLE IF NOT EXISTS seo_agent_rank_history (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id        UUID NOT NULL REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  tracked_id     UUID NOT NULL REFERENCES seo_agent_rank_keywords (id) ON DELETE CASCADE,
  keyword        TEXT NOT NULL,
  check_date     DATE NOT NULL,
  rank_absolute  INT,
  found_url      TEXT,
  cost_usd       NUMERIC(10, 5),
  source         TEXT NOT NULL DEFAULT 'dataforseo',
  UNIQUE (tracked_id, check_date)
);

CREATE TABLE IF NOT EXISTS seo_agent_items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     BIGINT NOT NULL,
  client_id       UUID,
  project_id      UUID,
  site_id         UUID REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  proposal_type   TEXT NOT NULL,
  workflow_code   TEXT,
  severity        TEXT NOT NULL DEFAULT 'info',
  title           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  payload_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  approval_id     UUID,
  expires_at      TIMESTAMPTZ NOT NULL,
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  decision_note   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seo_agent_items_status ON seo_agent_items (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_seo_agent_items_client ON seo_agent_items (client_id);
CREATE INDEX IF NOT EXISTS idx_seo_agent_items_customer ON seo_agent_items (customer_id);

CREATE TABLE IF NOT EXISTS seo_agent_item_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id     UUID NOT NULL REFERENCES seo_agent_items (id) ON DELETE CASCADE,
  action      TEXT NOT NULL,
  actor       TEXT,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seo_agent_reports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       UUID REFERENCES seo_agent_sites (id) ON DELETE CASCADE,
  customer_id   BIGINT NOT NULL,
  client_id     UUID,
  project_id    UUID,
  period_from   DATE,
  period_to     DATE,
  title         TEXT NOT NULL,
  content_md    TEXT NOT NULL,
  kpis          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seo_agent_reports_client ON seo_agent_reports (client_id);

COMMENT ON TABLE seo_agent_items IS
  'Agent output waiting for CEO/MKL. Approving records the decision and does not edit the client site.';

COMMIT;
