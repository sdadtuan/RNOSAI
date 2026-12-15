-- B11 down.

DROP TABLE IF EXISTS meta_onboarding_checklist;
DROP TABLE IF EXISTS meta_account_health_snapshots;
DELETE FROM schema_migrations WHERE version = 'b11-health';
