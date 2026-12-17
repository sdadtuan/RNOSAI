-- AI Agent quản lý: third provider "AI khác" (generic OpenAI-compatible endpoint) + its API key (encrypted at rest).
-- Idempotent. Also applied lazily by AiOrchestratorRepository.ensureSchema().

ALTER TABLE crm_ai_orch_settings
  ADD COLUMN IF NOT EXISTS custom_base_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_model TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_fallback_openai BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS custom_api_key_enc BYTEA,
  ADD COLUMN IF NOT EXISTS custom_key_last4 TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_key_updated_by TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_key_updated_at TIMESTAMPTZ;
