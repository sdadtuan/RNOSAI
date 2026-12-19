-- GĐ3 D1 (3/3) down. Run first (workflow -> risk-controls -> cr-core).
DROP TABLE IF EXISTS meta_workflow_timers;
DROP TABLE IF EXISTS meta_workflow_state;
DROP TABLE IF EXISTS meta_workflow_jobs;
DELETE FROM schema_migrations WHERE version = 'gd3-d1-workflow';
