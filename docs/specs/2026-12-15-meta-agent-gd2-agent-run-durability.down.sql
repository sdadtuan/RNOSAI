UPDATE meta_agent_runs SET status = 'cancelled', error = 'down_migration' WHERE status = 'failed';
ALTER TABLE meta_agent_runs DROP CONSTRAINT IF EXISTS meta_agent_runs_status_check;
ALTER TABLE meta_agent_runs
    ADD CONSTRAINT meta_agent_runs_status_check
    CHECK (status IN ('running', 'completed', 'cancelled'));
ALTER TABLE meta_shadow_actions DROP COLUMN IF EXISTS playbook_code;
DO $$
BEGIN
    IF to_regclass('public.meta_human_decisions') IS NOT NULL THEN
        ALTER TABLE meta_human_decisions DROP COLUMN IF EXISTS client_id;
    END IF;
END $$;
DELETE FROM schema_migrations WHERE version = 'c11-agent-run-durability';
