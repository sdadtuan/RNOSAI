-- Roll back automation engine wave 1.
-- Drops only the tables and columns added by automation-engine-w1.sql,
-- restores the previous execution status CHECK, and drops schema pgboss
-- if the worker created it. Does not UPDATE automation_workflows.
-- Do not run until a backup of rnosaidb (PostgreSQL 15, host port 5433) exists.
-- Restoring the old CHECK fails if any execution row is still waiting_budget.

DROP TABLE IF EXISTS automation_approval_events;
DROP TABLE IF EXISTS automation_approvals;
DROP TABLE IF EXISTS automation_execution_steps;
DROP TABLE IF EXISTS automation_cost_ledger;
DROP TABLE IF EXISTS automation_budget_caps;
DROP TABLE IF EXISTS automation_webhook_allowlist;
DROP TABLE IF EXISTS automation_settings;

DROP INDEX IF EXISTS idx_automation_workflows_customer;

ALTER TABLE automation_workflows
  DROP COLUMN IF EXISTS customer_id,
  DROP COLUMN IF EXISTS project_id,
  DROP COLUMN IF EXISTS webhook_secret_hash,
  DROP COLUMN IF EXISTS webhook_secret_enc;

ALTER TABLE automation_workflow_executions
  DROP COLUMN IF EXISTS customer_id,
  DROP COLUMN IF EXISTS project_id;

ALTER TABLE automation_workflow_executions
  DROP CONSTRAINT IF EXISTS automation_workflow_executions_status_check;

ALTER TABLE automation_workflow_executions
  ADD CONSTRAINT automation_workflow_executions_status_check
  CHECK (status IN (
    'pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'
  ));

DROP SCHEMA IF EXISTS pgboss CASCADE;
