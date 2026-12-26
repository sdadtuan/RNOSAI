-- SEO UAT batch 5 (S5-13): idempotent AI budget alert ledger.
-- Apply only after deploy is approved. Does not drop usage rows.

CREATE TABLE IF NOT EXISTS seo_aeo.seo_ai_budget_events (
  id           SERIAL PRIMARY KEY,
  period_kind  TEXT NOT NULL,
  period_key   TEXT NOT NULL,
  threshold    TEXT NOT NULL,
  spend_usd    NUMERIC(12, 5) NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (period_kind, period_key, threshold)
);

CREATE INDEX IF NOT EXISTS idx_seo_ai_budget_events_period
  ON seo_aeo.seo_ai_budget_events (period_kind, period_key);
