-- SEO report GĐ1-E. Additive only. Content audit columns, period plans, published URL.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.

BEGIN;

ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS h2_count INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS image_count INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS images_missing_alt INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS internal_links INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS external_links INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS faq_count INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS title_length INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS meta_desc_length INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS word_count INT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS schema_types TEXT[];
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS page_type TEXT;
ALTER TABLE seo_agent_page_content_stats ADD COLUMN IF NOT EXISTS quality_score INT;

CREATE TABLE IF NOT EXISTS seo_content_period_plans (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period           TEXT NOT NULL,
  planned_count    INT NOT NULL,
  note             TEXT NOT NULL DEFAULT '',
  entered_by       TEXT NOT NULL,
  entered_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by       TEXT NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_status  TEXT NOT NULL DEFAULT 'pending',
  approved_by      TEXT,
  approved_at      TIMESTAMPTZ,
  CONSTRAINT seo_content_period_plans_period_chk CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT seo_content_period_plans_count_chk CHECK (planned_count >= 0),
  CONSTRAINT seo_content_period_plans_status_chk CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  UNIQUE (customer_id, period)
);

ALTER TABLE seo_aeo.seo_content ADD COLUMN IF NOT EXISTS published_url TEXT;

COMMIT;
