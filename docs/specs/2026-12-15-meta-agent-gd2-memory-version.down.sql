DROP INDEX IF EXISTS uq_meta_client_memory_version;
DELETE FROM schema_migrations WHERE version = 'c14-memory-version';
