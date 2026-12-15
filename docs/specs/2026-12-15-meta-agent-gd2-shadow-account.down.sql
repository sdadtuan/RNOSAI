DROP INDEX IF EXISTS idx_meta_shadow_actions_account;
ALTER TABLE meta_shadow_actions DROP COLUMN IF EXISTS ad_account_id;
ALTER TABLE meta_shadow_actions DROP COLUMN IF EXISTS run_id;
DELETE FROM schema_migrations WHERE version = 'c12-shadow-account';
