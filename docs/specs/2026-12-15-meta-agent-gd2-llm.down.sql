DROP TABLE IF EXISTS meta_llm_spend;
DROP TABLE IF EXISTS meta_llm_platform_spend;
DELETE FROM schema_migrations WHERE version = 'c15-llm';
