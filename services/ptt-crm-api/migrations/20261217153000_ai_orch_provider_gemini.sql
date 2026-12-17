-- AI Agent quản lý: provider switch (OpenAI gpt-6.3-astra / Gemini) + Gemini API key (encrypted at rest).
-- Idempotent. Also applied lazily by AiOrchestratorRepository.ensureSchema().

ALTER TABLE crm_ai_orch_settings
  ADD COLUMN IF NOT EXISTS llm_provider TEXT NOT NULL DEFAULT 'openai',
  ADD COLUMN IF NOT EXISTS stage_providers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS openai_model TEXT NOT NULL DEFAULT 'gpt-6.3-astra',
  ADD COLUMN IF NOT EXISTS gemini_model TEXT NOT NULL DEFAULT 'gemini-3.8-flash',
  ADD COLUMN IF NOT EXISTS gemini_fallback_openai BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS gemini_api_key_enc BYTEA,
  ADD COLUMN IF NOT EXISTS gemini_key_last4 TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gemini_key_updated_by TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gemini_key_updated_at TIMESTAMPTZ;
