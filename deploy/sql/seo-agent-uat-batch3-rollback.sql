-- Rollback SEO UAT batch 3 KPI columns. Does not delete KPI rows.

ALTER TABLE seo_aeo.seo_strategy_kpis DROP COLUMN IF EXISTS deadline;
ALTER TABLE seo_aeo.seo_strategy_kpis DROP COLUMN IF EXISTS period;
