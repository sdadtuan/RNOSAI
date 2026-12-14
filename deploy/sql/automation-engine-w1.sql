-- Automation engine wave 1.
-- Additive only: new tables, new nullable columns, and a wider status CHECK.
-- Does not UPDATE or DELETE existing automation_workflows rows and does not
-- activate the workflow that is already stored.
--
-- Apply only at deploy, after pg_dump of the database the API uses:
--   PostgreSQL 15.18, host port 5433 (docker rnosai-postgres), database rnosaidb.
--   Do not apply this to PostgreSQL 18 on host port 5432 (pttshop).
--
-- pg-boss creates its own schema `pgboss` when the automation worker calls
-- PgBoss.start(). This file does not create that schema. The worker is shipped
-- with AUTOMATION_WORKER_ENABLED=false, so `pgboss` appears only after that
-- process is started on purpose.
--
-- Live CHECK on rnosaidb (2026-12-13), automation_workflow_executions_status_check:
-- CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'running'::character varying, 'waiting'::character varying, 'succeeded'::character varying, 'failed'::character varying, 'cancelled'::character varying])::text[])))
-- The replacement keeps every value above and adds waiting_budget.
-- crm_customers.id is bigint. automation_workflow_executions.id is uuid.

BEGIN;

ALTER TABLE automation_workflows
  ADD COLUMN IF NOT EXISTS customer_id BIGINT REFERENCES crm_customers (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS project_id UUID,
  ADD COLUMN IF NOT EXISTS webhook_secret_hash TEXT,
  ADD COLUMN IF NOT EXISTS webhook_secret_enc TEXT;

ALTER TABLE automation_workflow_executions
  ADD COLUMN IF NOT EXISTS customer_id BIGINT,
  ADD COLUMN IF NOT EXISTS project_id UUID;

COMMENT ON COLUMN automation_workflows.project_id IS
  'SEO project id. Nullable UUID with no foreign key until seo_aeo.seo_projects exists.';

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'automation_workflow_executions'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) ILIKE '%status%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE automation_workflow_executions DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE automation_workflow_executions
  ADD CONSTRAINT automation_workflow_executions_status_check
  CHECK (((status)::text = ANY ((ARRAY[
    'pending'::character varying,
    'running'::character varying,
    'waiting'::character varying,
    'succeeded'::character varying,
    'failed'::character varying,
    'cancelled'::character varying,
    'waiting_budget'::character varying
  ])::text[])));

CREATE INDEX IF NOT EXISTS idx_automation_workflows_customer
  ON automation_workflows (customer_id)
  WHERE customer_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS automation_execution_steps (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id    UUID NOT NULL REFERENCES automation_workflow_executions (id) ON DELETE CASCADE,
  node_key        VARCHAR(64) NOT NULL,
  node_type       VARCHAR(32) NOT NULL,
  attempt         INT NOT NULL DEFAULT 1,
  status          VARCHAR(32) NOT NULL,
  input_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message   TEXT,
  cost_usd        NUMERIC(12, 6),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at        TIMESTAMPTZ,
  UNIQUE (execution_id, node_key, attempt)
);

CREATE TABLE IF NOT EXISTS automation_approvals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id    UUID NOT NULL REFERENCES automation_workflow_executions (id) ON DELETE CASCADE,
  node_key        VARCHAR(64) NOT NULL,
  customer_id     BIGINT,
  project_id      UUID,
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL DEFAULT '',
  payload_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  status          VARCHAR(16) NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_by    TEXT,
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL,
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  decision_note   TEXT
);

CREATE INDEX IF NOT EXISTS idx_automation_approvals_status_expires
  ON automation_approvals (status, expires_at);

CREATE TABLE IF NOT EXISTS automation_approval_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id     UUID NOT NULL REFERENCES automation_approvals (id) ON DELETE CASCADE,
  action          VARCHAR(32) NOT NULL,
  actor           TEXT,
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_budget_caps (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope             VARCHAR(16) NOT NULL CHECK (scope IN ('global', 'customer', 'project')),
  scope_id          TEXT NOT NULL DEFAULT '',
  provider          VARCHAR(32) NOT NULL CHECK (provider IN (
                      'openai', 'gemini', 'perplexity', 'dataforseo', 'pagespeed', 'other', 'all'
                    )),
  daily_cap_usd     NUMERIC(12, 4),
  monthly_cap_usd   NUMERIC(12, 4),
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by        TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (scope, scope_id, provider)
);

CREATE TABLE IF NOT EXISTS automation_cost_ledger (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id    UUID REFERENCES automation_workflow_executions (id) ON DELETE SET NULL,
  node_key        VARCHAR(64),
  provider        VARCHAR(32) NOT NULL,
  units           NUMERIC(12, 4),
  cost_usd        NUMERIC(12, 6) NOT NULL,
  customer_id     BIGINT,
  project_id      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automation_cost_ledger_customer_created
  ON automation_cost_ledger (customer_id, created_at);

CREATE INDEX IF NOT EXISTS idx_automation_cost_ledger_provider_created
  ON automation_cost_ledger (provider, created_at);

CREATE TABLE IF NOT EXISTS automation_webhook_allowlist (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  host        TEXT NOT NULL UNIQUE,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_settings (
  key         TEXT PRIMARY KEY,
  value_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
