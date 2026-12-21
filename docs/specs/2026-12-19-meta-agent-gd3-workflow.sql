-- GĐ3 D1 (3/3): durable workflow tables behind ptt_meta.workflow_port (Postgres adapter, implemented in D2/D7).
--
-- Column names match REAP_DEAD_JOBS_SQL, CLAIM_JOB_SQL, ENQUEUE_JOB_SQL, TRANSITION_SQL and DUE_TIMERS_SQL.
-- ENQUEUE_JOB_SQL does not pass id, so ids default to gen_random_uuid().
-- Strict tenant RLS like meta_studio_items (C24): CLAIM_JOB_SQL and DUE_TIMERS_SQL only see rows of the
-- app.tenant_id set for the transaction. No code reads these tables in D1.
-- Step history and per-transition idempotency keys have no table yet (proposal: meta_workflow_steps in D2).

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
BEGIN
  IF to_regclass('public.tenants') IS NULL THEN
    RAISE EXCEPTION 'gd3-d1-workflow needs table tenants (B3 tenant migration)';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS meta_workflow_jobs (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    workflow_id      TEXT NOT NULL,
    job_type         VARCHAR(64) NOT NULL,
    payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
    idempotency_key  TEXT NOT NULL,
    meta_call_key    TEXT,
    writes_meta      BOOLEAN NOT NULL DEFAULT FALSE,
    status           VARCHAR(16) NOT NULL DEFAULT 'pending',
    attempts         INTEGER NOT NULL DEFAULT 0,
    max_attempts     INTEGER NOT NULL DEFAULT 5,
    run_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_by        TEXT,
    locked_until     TIMESTAMPTZ,
    last_error       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    CHECK (NOT writes_meta OR meta_call_key IS NOT NULL),
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'dead')),
    CHECK (attempts >= 0 AND max_attempts >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_workflow_jobs_meta_call_key
    ON meta_workflow_jobs (tenant_id, meta_call_key) WHERE meta_call_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_meta_workflow_jobs_claim ON meta_workflow_jobs (status, run_at, id);
CREATE INDEX IF NOT EXISTS idx_meta_workflow_jobs_tenant_claim ON meta_workflow_jobs (tenant_id, status, run_at);

CREATE TABLE IF NOT EXISTS meta_workflow_state (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL REFERENCES tenants (id),
    workflow_id    TEXT NOT NULL,
    workflow_type  VARCHAR(64) NOT NULL,
    state          VARCHAR(64) NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, workflow_id)
);

CREATE TABLE IF NOT EXISTS meta_workflow_timers (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants (id),
    workflow_id      TEXT NOT NULL,
    kind             VARCHAR(64) NOT NULL,
    run_at           TIMESTAMPTZ NOT NULL,
    deadline_at      TIMESTAMPTZ NOT NULL,
    idempotency_key  TEXT NOT NULL,
    status           VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    CHECK (status IN ('pending', 'fired', 'cancelled')),
    CHECK (deadline_at >= run_at)
);
CREATE INDEX IF NOT EXISTS idx_meta_workflow_timers_due ON meta_workflow_timers (status, run_at, id);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['meta_workflow_jobs', 'meta_workflow_state', 'meta_workflow_timers']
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

INSERT INTO schema_migrations (version, description)
VALUES ('gd3-d1-workflow', 'GĐ3 workflow jobs, state and timers with strict tenant RLS')
ON CONFLICT (version) DO NOTHING;
