DROP TABLE IF EXISTS meta_object_pins;
DROP TABLE IF EXISTS meta_playbooks;
DROP TABLE IF EXISTS meta_autonomy_settings;
DELETE FROM schema_migrations WHERE version = 'c7-autonomy';
