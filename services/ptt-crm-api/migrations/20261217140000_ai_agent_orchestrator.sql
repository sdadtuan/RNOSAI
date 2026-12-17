-- AI Agent quản lý (orchestrator): AI mode switches, runs, steps, events.
-- Idempotent. Also applied lazily at runtime by AiOrchestratorRepository.ensureSchema().

CREATE TABLE IF NOT EXISTS crm_ai_orch_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  global_mode TEXT NOT NULL DEFAULT 'manual',
  stage_modes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  value_threshold_vnd BIGINT NOT NULL DEFAULT 200000000,
  trigger_statuses_json JSONB NOT NULL DEFAULT '["chot"]'::jsonb,
  final_reviewer_positions_json JSONB NOT NULL DEFAULT '["ceo","marketing-leader","mkt-leader","leader"]'::jsonb,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO crm_ai_orch_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS crm_ai_orch_deal_overrides (
  lead_id BIGINT PRIMARY KEY,
  mode TEXT,
  stage_modes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crm_ai_orch_runs (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  current_step TEXT,
  approval_policy TEXT NOT NULL DEFAULT 'ceo_only',
  modes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  handoff_code TEXT,
  handoff_reason TEXT,
  ceo_decision TEXT,
  ceo_decision_by TEXT,
  ceo_decision_at TIMESTAMPTZ,
  ceo_decision_notes TEXT,
  final_decision TEXT,
  final_decision_by TEXT,
  final_decision_at TIMESTAMPTZ,
  final_decision_notes TEXT,
  next_tick_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_until TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_ai_orch_runs_active_lead
  ON crm_ai_orch_runs (lead_id) WHERE status NOT IN ('completed', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_crm_ai_orch_runs_tick
  ON crm_ai_orch_runs (status, next_tick_at);

CREATE TABLE IF NOT EXISTS crm_ai_orch_steps (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES crm_ai_orch_runs(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  stage TEXT,
  mode TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  output_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  handoff_code TEXT,
  handoff_reason TEXT,
  error_text TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, step_key)
);

CREATE TABLE IF NOT EXISTS crm_ai_orch_events (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES crm_ai_orch_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_crm_ai_orch_events_run ON crm_ai_orch_events (run_id, id DESC);
