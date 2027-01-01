-- SEO report GĐ4-D. Additive only. Sample-page acceptance checklist.
-- Do not run on production unless the owner says OK deploy.
-- Target: PostgreSQL, database rnosaidb, host port 5433. Do not run on port 5432.
-- Requires crm_customers.

BEGIN;

CREATE TABLE IF NOT EXISTS seo_content_acceptance_checks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      BIGINT NOT NULL REFERENCES crm_customers (id) ON DELETE CASCADE,
  period           TEXT NOT NULL,
  url              TEXT NOT NULL,
  check_item       TEXT NOT NULL,
  passed           BOOLEAN NOT NULL,
  note             TEXT NOT NULL DEFAULT '',
  checked_by       TEXT NOT NULL,
  checked_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_status  TEXT NOT NULL DEFAULT 'pending',
  approved_by      TEXT,
  approved_at      TIMESTAMPTZ,
  CONSTRAINT seo_content_acceptance_checks_period_chk CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT seo_content_acceptance_checks_url_chk CHECK (url <> ''),
  CONSTRAINT seo_content_acceptance_checks_item_chk CHECK (check_item <> ''),
  CONSTRAINT seo_content_acceptance_checks_approval_chk CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT seo_content_acceptance_checks_uq UNIQUE (customer_id, period, url, check_item)
);

CREATE INDEX IF NOT EXISTS idx_seo_content_acceptance_checks_customer_period
  ON seo_content_acceptance_checks (customer_id, period, approval_status);

COMMIT;
