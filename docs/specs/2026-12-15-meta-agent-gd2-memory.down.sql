DROP TABLE IF EXISTS meta_recommendation_rank_features;
DROP TABLE IF EXISTS meta_client_memory;
DELETE FROM schema_migrations WHERE version = 'c13-memory';
