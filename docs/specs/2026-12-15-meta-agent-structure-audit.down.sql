-- B10 down. Leaves the B4 meta_agent_audit_log in place.

DROP TABLE IF EXISTS meta_health_scores;
DROP TABLE IF EXISTS meta_audit_findings;
DROP TABLE IF EXISTS meta_entity_snapshots;
DROP TABLE IF EXISTS meta_entities;
DELETE FROM schema_migrations WHERE version = 'b10-struct';
