DROP TABLE IF EXISTS meta_change_batches;
DELETE FROM schema_migrations WHERE version = 'c5-learning-batches';
