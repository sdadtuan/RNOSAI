DROP TABLE IF EXISTS kb_claims;
DROP TABLE IF EXISTS kb_sources;
DROP TABLE IF EXISTS brand_kits;
DELETE FROM schema_migrations WHERE version = 'b15-brand-kb';
