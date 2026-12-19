-- GĐ3 D2: workflow step history, one-active-CR-per-object locks, and two tightenings of D1 tables.
-- Runs after the three D1 files (gd3-d1-cr-core, gd3-d1-risk-controls, gd3-d1-workflow).
--
-- 1. meta_workflow_steps: append-only history of WorkflowPort steps; UNIQUE (tenant_id, workflow_id,
--    idempotency_key) makes a replayed transition return the recorded step.
-- 2. meta_cr_object_locks: one row per object held by an active ChangeRequest (proposal). A row is
--    inserted when the CR is created and deleted when the CR reaches a terminal state, in the same
--    transaction. Not backfilled: pre-GĐ3 rows of campaign_write_requests are checked by the code.
-- 3. change_request_approvals also refuses TRUNCATE (D1 trigger only covered UPDATE and DELETE).
-- 4. meta_workflow_jobs: writes_meta = true needs a non-blank meta_call_key ('' and '   ' no longer pass).
--
-- New tables use strict tenant RLS like meta_studio_items (C24). Nothing reads them while
-- PTT_META_AGENT_CR_CORE_ENABLED is off.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
DECLARE
  needed text;
BEGIN
  FOREACH needed IN ARRAY ARRAY['gd3-d1-cr-core', 'gd3-d1-risk-controls', 'gd3-d1-workflow']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = needed) THEN
      RAISE EXCEPTION 'gd3-d2-cr-workflow needs migration % (apply the three GĐ3 D1 files first)', needed;
    END IF;
  END LOOP;
END $$;

-- 1. meta_workflow_steps
CREATE TABLE IF NOT EXISTS meta_workflow_steps (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    workflow_id      TEXT NOT NULL,
    workflow_type    VARCHAR(64) NOT NULL,
    from_state       VARCHAR(64),
    to_state         VARCHAR(64) NOT NULL,
    idempotency_key  TEXT NOT NULL,
    actor_id         TEXT,
    reason           TEXT,
    metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, workflow_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_meta_workflow_steps_history
    ON meta_workflow_steps (tenant_id, workflow_id, created_at, id);

CREATE OR REPLACE FUNCTION ptt_meta_workflow_steps_no_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'meta_workflow_steps_append_only';
END;
$$;

DROP TRIGGER IF EXISTS ptt_meta_workflow_steps_block ON meta_workflow_steps;
CREATE TRIGGER ptt_meta_workflow_steps_block
    BEFORE UPDATE OR DELETE ON meta_workflow_steps
    FOR EACH ROW
    EXECUTE PROCEDURE ptt_meta_workflow_steps_no_change();

DROP TRIGGER IF EXISTS ptt_meta_workflow_steps_block_truncate ON meta_workflow_steps;
CREATE TRIGGER ptt_meta_workflow_steps_block_truncate
    BEFORE TRUNCATE ON meta_workflow_steps
    FOR EACH STATEMENT
    EXECUTE PROCEDURE ptt_meta_workflow_steps_no_change();

-- 2. meta_cr_object_locks
CREATE TABLE IF NOT EXISTS meta_cr_object_locks (
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    object_level  VARCHAR(16) NOT NULL,
    object_id     VARCHAR(128) NOT NULL,
    cr_id         UUID NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, object_level, object_id),
    CHECK (object_level IN ('campaign', 'adset', 'ad', 'audience', 'account')),
    FOREIGN KEY (tenant_id, cr_id) REFERENCES campaign_write_requests (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_meta_cr_object_locks_cr ON meta_cr_object_locks (tenant_id, cr_id);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['meta_workflow_steps', 'meta_cr_object_locks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      || 'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      'ptt_meta_tenant_' || tbl, tbl
    );
  END LOOP;
END $$;

-- 3. change_request_approvals: TRUNCATE is refused too (reuses the D1 function).
DROP TRIGGER IF EXISTS ptt_meta_cr_approvals_block_truncate ON change_request_approvals;
CREATE TRIGGER ptt_meta_cr_approvals_block_truncate
    BEFORE TRUNCATE ON change_request_approvals
    FOR EACH STATEMENT
    EXECUTE PROCEDURE ptt_meta_cr_approvals_no_change();

-- 4. meta_workflow_jobs: non-blank meta_call_key for writes_meta jobs. Existing violations stop the
-- migration; no data is changed here.
DO $$
DECLARE
  bad bigint;
  old_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'meta_workflow_jobs_meta_call_key_check'
             AND conrelid = 'meta_workflow_jobs'::regclass) THEN
    RETURN;
  END IF;
  SELECT COUNT(*) INTO bad FROM meta_workflow_jobs
  WHERE writes_meta AND (meta_call_key IS NULL OR btrim(meta_call_key) = '');
  IF bad > 0 THEN
    RAISE EXCEPTION 'gd3-d2-cr-workflow refused: % meta_workflow_jobs row(s) have writes_meta without a meta_call_key', bad;
  END IF;
  FOR old_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'meta_workflow_jobs'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) = 'CHECK (((NOT writes_meta) OR (meta_call_key IS NOT NULL)))'
  LOOP
    EXECUTE format('ALTER TABLE meta_workflow_jobs DROP CONSTRAINT %I', old_name);
  END LOOP;
  ALTER TABLE meta_workflow_jobs ADD CONSTRAINT meta_workflow_jobs_meta_call_key_check
    CHECK (NOT writes_meta OR (meta_call_key IS NOT NULL AND btrim(meta_call_key) <> ''));
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('gd3-d2-cr-workflow', 'GĐ3 D2 workflow steps, CR object locks, approvals TRUNCATE guard, non-blank meta_call_key')
ON CONFLICT (version) DO NOTHING;
