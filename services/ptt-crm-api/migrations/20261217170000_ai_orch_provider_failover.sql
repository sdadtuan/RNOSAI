-- AI Agent quản lý: provider failover order ("Thứ tự dự phòng") + provider health (cooldown / key-billing errors).
-- Idempotent. Also applied lazily by AiOrchestratorRepository.ensureSchema().

ALTER TABLE crm_ai_orch_settings
  ADD COLUMN IF NOT EXISTS provider_failover_json JSONB,
  ADD COLUMN IF NOT EXISTS provider_health_json JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Initialise once: default order gemini, custom, openai (openai enabled).
-- If an old fallback-to-OpenAI switch was on, OpenAI is placed right after that provider.
UPDATE crm_ai_orch_settings
   SET provider_failover_json = CASE
     WHEN gemini_fallback_openai AND custom_fallback_openai THEN
       '[{"provider":"gemini","enabled":true},{"provider":"openai","enabled":true},{"provider":"custom","enabled":true}]'::jsonb
     WHEN gemini_fallback_openai THEN
       '[{"provider":"gemini","enabled":true},{"provider":"openai","enabled":true},{"provider":"custom","enabled":true}]'::jsonb
     WHEN custom_fallback_openai THEN
       '[{"provider":"gemini","enabled":true},{"provider":"custom","enabled":true},{"provider":"openai","enabled":true}]'::jsonb
     ELSE
       '[{"provider":"gemini","enabled":true},{"provider":"custom","enabled":true},{"provider":"openai","enabled":true}]'::jsonb
   END
 WHERE provider_failover_json IS NULL;
