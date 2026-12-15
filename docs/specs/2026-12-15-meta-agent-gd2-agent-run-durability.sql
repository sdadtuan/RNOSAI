-- C11 review: durable run status, playbook on shadow rows, client on human decisions.
-- The partial unique index ignores cancelled rows. Failed rows still occupy the window.

ALTER TABLE meta_shadow_actions ADD COLUMN IF NOT EXISTS playbook_code TEXT;

DO $$
BEGIN
    IF to_regclass('public.meta_human_decisions') IS NOT NULL THEN
        ALTER TABLE meta_human_decisions ADD COLUMN IF NOT EXISTS client_id UUID;
    END IF;
END $$;

DO $$
DECLARE
    cons name;
BEGIN
    SELECT c.conname INTO cons
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'meta_agent_runs' AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%';
    IF cons IS NOT NULL THEN
        EXECUTE format('ALTER TABLE meta_agent_runs DROP CONSTRAINT %I', cons);
    END IF;
END $$;

ALTER TABLE meta_agent_runs
    ADD CONSTRAINT meta_agent_runs_status_check
    CHECK (status IN ('running', 'completed', 'cancelled', 'failed'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_agent_runs_workflow
    ON meta_agent_runs (tenant_id, workflow_id)
    WHERE status <> 'cancelled';

INSERT INTO schema_migrations (version, description)
VALUES ('c11-agent-run-durability', 'running rows, failed status, shadow playbook')
ON CONFLICT (version) DO NOTHING;
