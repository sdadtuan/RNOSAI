-- SEO report GĐ2-A. Additive only. Competitor profiles and budget status.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires GĐ1 tables seo_report_manual_inputs and seo_report_source_status,
-- plus crm_customers and seo_agent_sites.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_competitor_profiles (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  site_id           UUID REFERENCES seo_agent_sites (id) ON DELETE SET NULL,
  domain            TEXT NOT NULL,
  name              TEXT NOT NULL DEFAULT '',
  competitor_group  TEXT NOT NULL DEFAULT 'trực tiếp',
  selection_reason  TEXT NOT NULL DEFAULT '',
  notes             TEXT NOT NULL DEFAULT '',
  source            TEXT NOT NULL DEFAULT 'manual',
  entered_by        TEXT NOT NULL,
  entered_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by        TEXT NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_status   TEXT NOT NULL DEFAULT 'pending',
  approved_by       TEXT,
  approved_at       TIMESTAMPTZ,
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT seo_competitor_profiles_customer_domain_uq UNIQUE (customer_id, domain),
  CONSTRAINT seo_competitor_profiles_group_chk CHECK (competitor_group IN ('trực tiếp', 'gián tiếp', 'thị trường', 'tìm kiếm')),
  CONSTRAINT seo_competitor_profiles_source_chk CHECK (source IN ('onboarding', 'manual')),
  CONSTRAINT seo_competitor_profiles_approval_chk CHECK (approval_status IN ('pending', 'approved', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_seo_competitor_profiles_customer
  ON seo_competitor_profiles (customer_id, approval_status, active);

ALTER TABLE seo_report_source_status DROP CONSTRAINT IF EXISTS seo_report_source_status_status_chk;
ALTER TABLE seo_report_source_status ADD CONSTRAINT seo_report_source_status_status_chk CHECK (
  status IN ('ok', 'chưa đồng bộ', 'chưa nhập', 'lỗi nguồn', 'vượt hạn mức', 'tắt cờ', 'vượt ngân sách')
);

COMMIT;
