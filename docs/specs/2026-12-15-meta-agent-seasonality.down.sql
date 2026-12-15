DROP TABLE IF EXISTS meta_handoffs;
DROP TABLE IF EXISTS meta_seasonality_calendar;
DELETE FROM schema_migrations WHERE version = 'b12-season';
