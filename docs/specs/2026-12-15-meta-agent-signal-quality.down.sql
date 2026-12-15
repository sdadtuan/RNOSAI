DROP TABLE IF EXISTS meta_capi_param_checks;
DROP TABLE IF EXISTS meta_signal_quality_snapshots;
DELETE FROM schema_migrations WHERE version = 'b13-signal';
