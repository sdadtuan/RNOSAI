-- Down for meta-llm-providers. Drops the new tables and the nullable provider columns only.

BEGIN;

ALTER TABLE IF EXISTS meta_llm_spend DROP COLUMN IF EXISTS provider;
ALTER TABLE IF EXISTS content_generation_costs DROP COLUMN IF EXISTS provider;

DROP TRIGGER IF EXISTS trg_llm_provider_audit_append_only ON llm_provider_audit_log;
DROP FUNCTION IF EXISTS public.ptt_llm_provider_audit_append_only();
DROP TABLE IF EXISTS llm_provider_audit_log;
DROP TABLE IF EXISTS llm_provider_selections;
DROP TABLE IF EXISTS llm_model_prices;
DELETE FROM schema_migrations WHERE version = 'meta-llm-providers';

COMMIT;
