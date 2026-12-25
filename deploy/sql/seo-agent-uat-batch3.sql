-- SEO UAT batch 3 (S5-31): optional KPI period / deadline.
-- Idempotent. Apply only on non-production until deploy is approved.
-- Does not drop data.

ALTER TABLE seo_aeo.seo_strategy_kpis
  ADD COLUMN IF NOT EXISTS period TEXT NOT NULL DEFAULT '';

ALTER TABLE seo_aeo.seo_strategy_kpis
  ADD COLUMN IF NOT EXISTS deadline DATE;
