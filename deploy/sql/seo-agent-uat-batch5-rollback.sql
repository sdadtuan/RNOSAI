-- Rollback SEO UAT batch 5 AI budget alert ledger. Does not delete cost ledger rows.

DROP INDEX IF EXISTS seo_aeo.idx_seo_ai_budget_events_period;
DROP TABLE IF EXISTS seo_aeo.seo_ai_budget_events;
