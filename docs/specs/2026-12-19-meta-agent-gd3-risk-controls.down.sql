-- GĐ3 D1 (2/3) down. Run after the workflow down, before the cr-core down.
DROP TABLE IF EXISTS meta_circuit_breakers;
DROP TABLE IF EXISTS meta_kill_switches;
DELETE FROM schema_migrations WHERE version = 'gd3-d1-risk-controls';
