DROP TABLE IF EXISTS meta_preflight_checks;
DROP TABLE IF EXISTS meta_preflight_dictionaries;
DELETE FROM schema_migrations WHERE version = 'c8-preflight';
