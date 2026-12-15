DROP TABLE IF EXISTS meta_policy_evaluations;
DROP TABLE IF EXISTS meta_policies;
DELETE FROM schema_migrations WHERE version = 'c4-policy';
