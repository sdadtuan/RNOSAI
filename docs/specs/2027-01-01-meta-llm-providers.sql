-- Multi-provider LLM selection for Content Agent E3. Default: no selection rows, fallback off.
-- Requires tenants and schema_migrations. Does not GRANT.
-- Version length 19, within VARCHAR(32). schema_migrations.version stays as created by earlier migrations.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.tenants') IS NULL THEN
    RAISE EXCEPTION 'meta-llm-providers needs tenants';
  END IF;
  IF to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'meta-llm-providers needs schema_migrations';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS llm_provider_selections (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants (id),
  scope               TEXT NOT NULL,
  task_name           TEXT,
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL,
  fallback_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_providers  TEXT[] NOT NULL DEFAULT '{}',
  updated_by          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_reason         TEXT,
  CONSTRAINT llm_provider_selections_scope_chk CHECK (scope IN ('system', 'tenant')),
  CONSTRAINT llm_provider_selections_task_chk CHECK (
    task_name IS NULL OR task_name IN ('content_caption', 'content_reels', 'content_variants')
  ),
  CONSTRAINT llm_provider_selections_provider_chk CHECK (provider IN ('anthropic', 'openai', 'gemini', 'xai')),
  CONSTRAINT llm_provider_selections_model_chk CHECK (char_length(model) BETWEEN 3 AND 80),
  CONSTRAINT llm_provider_selections_system_task_chk CHECK (scope <> 'system' OR task_name IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS llm_provider_selections_tenant_task_uidx
  ON llm_provider_selections (tenant_id, scope, COALESCE(task_name, ''));

CREATE TABLE IF NOT EXISTS llm_provider_audit_log (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants (id),
  task_name           TEXT,
  action              TEXT NOT NULL,
  old_state           JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state           JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id       TEXT NOT NULL,
  actor_email         TEXT,
  reason              TEXT NOT NULL,
  typed_confirmation  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT llm_provider_audit_action_chk CHECK (action IN ('selection_update')),
  CONSTRAINT llm_provider_audit_reason_chk CHECK (char_length(btrim(reason)) >= 5)
);

CREATE TABLE IF NOT EXISTS llm_model_prices (
  provider                  TEXT NOT NULL,
  model                     TEXT NOT NULL,
  input_usd_per_million     NUMERIC(18, 8) NOT NULL,
  output_usd_per_million    NUMERIC(18, 8) NOT NULL,
  effective_on              DATE NOT NULL,
  source_url                TEXT NOT NULL,
  PRIMARY KEY (provider, model, effective_on),
  CONSTRAINT llm_model_prices_provider_chk CHECK (provider IN ('anthropic', 'openai', 'gemini', 'xai')),
  CONSTRAINT llm_model_prices_positive_chk CHECK (input_usd_per_million >= 0 AND output_usd_per_million >= 0)
);

CREATE INDEX IF NOT EXISTS llm_provider_audit_tenant_created_idx
  ON llm_provider_audit_log (tenant_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.ptt_llm_provider_audit_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'llm_provider_audit_log is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_llm_provider_audit_append_only ON llm_provider_audit_log;
CREATE TRIGGER trg_llm_provider_audit_append_only
  BEFORE UPDATE OR DELETE ON llm_provider_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.ptt_llm_provider_audit_append_only();

ALTER TABLE llm_provider_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_provider_selections FORCE ROW LEVEL SECURITY;
ALTER TABLE llm_provider_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_provider_audit_log FORCE ROW LEVEL SECURITY;
ALTER TABLE llm_model_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_model_prices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ptt_llm_provider_selections_tenant ON llm_provider_selections;
CREATE POLICY ptt_llm_provider_selections_tenant ON llm_provider_selections
  USING (
    tenant_id::text = NULLIF(current_setting('app.tenant_id', true), '')
    OR (
      scope = 'system'
      AND tenant_id::text = NULLIF(current_setting('app.llm_default_tenant_id', true), '')
    )
  )
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS ptt_llm_provider_audit_tenant ON llm_provider_audit_log;
CREATE POLICY ptt_llm_provider_audit_tenant ON llm_provider_audit_log
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS ptt_llm_model_prices_read ON llm_model_prices;
CREATE POLICY ptt_llm_model_prices_read ON llm_model_prices
  FOR SELECT
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL);

-- Prices copied from the official pages on 2027-01-01. Haiku keeps the policy break tiers in llm_gateway;
-- the row below is the published short-context pair used only to list the model.
INSERT INTO llm_model_prices (provider, model, input_usd_per_million, output_usd_per_million, effective_on, source_url)
VALUES
  ('anthropic', 'claude-haiku-5-5', 0.10, 0.50, DATE '2026-12-15', 'policy:llm.prices'),
  ('anthropic', 'claude-sonnet-5-5', 2, 10, DATE '2026-12-15', 'policy:llm.prices'),
  ('anthropic', 'claude-opus-5-5', 4, 20, DATE '2026-12-15', 'policy:llm.prices'),
  ('openai', 'gpt-6.3-astra', 8, 40, DATE '2027-01-01', 'https://developers.openai.com/api/docs/pricing'),
  ('openai', 'gpt-6.2-sol', 2, 10, DATE '2027-01-01', 'https://developers.openai.com/api/docs/pricing'),
  ('openai', 'gpt-6.1-terra', 1, 5, DATE '2027-01-01', 'https://developers.openai.com/api/docs/pricing'),
  ('openai', 'gpt-6-luna', 0.10, 0.50, DATE '2027-01-01', 'https://developers.openai.com/api/docs/pricing'),
  ('gemini', 'gemini-4-carbon', 4, 20, DATE '2027-01-01', 'https://aistudio.google.com/docs/pricing'),
  ('gemini', 'gemini-4-neon', 3, 15, DATE '2027-01-01', 'https://aistudio.google.com/docs/pricing'),
  ('gemini', 'gemini-helium', 1.50, 7.50, DATE '2027-01-01', 'https://aistudio.google.com/docs/pricing'),
  ('gemini', 'gemini-4-hydrogen', 1.50, 7.50, DATE '2027-01-01', 'https://aistudio.google.com/docs/pricing'),
  ('xai', 'grok-4.7', 2, 6, DATE '2027-01-01', 'https://docs.grok.com/developers/pricing'),
  ('xai', 'grok-4.6', 2, 6, DATE '2027-01-01', 'https://docs.grok.com/developers/pricing'),
  ('xai', 'grok-4.3', 1.25, 2.50, DATE '2027-01-01', 'https://docs.grok.com/developers/pricing')
ON CONFLICT (provider, model, effective_on) DO NOTHING;

DO $$
BEGIN
  IF to_regclass('public.meta_llm_spend') IS NOT NULL THEN
    ALTER TABLE meta_llm_spend ADD COLUMN IF NOT EXISTS provider TEXT;
  END IF;
  IF to_regclass('public.content_generation_costs') IS NOT NULL THEN
    ALTER TABLE content_generation_costs ADD COLUMN IF NOT EXISTS provider TEXT;
  END IF;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('meta-llm-providers', 'LLM provider selections, append-only audit, and model prices with tenant RLS')
ON CONFLICT (version) DO NOTHING;

COMMIT;
