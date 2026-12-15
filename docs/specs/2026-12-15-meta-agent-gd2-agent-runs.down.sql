DROP TABLE IF EXISTS meta_shadow_actions;
DROP TABLE IF EXISTS meta_playbook_runs;
DROP TABLE IF EXISTS meta_agent_runs;
DELETE FROM schema_migrations WHERE version = 'c10-agent-runs';
