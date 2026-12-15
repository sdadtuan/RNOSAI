-- B9 down. Does not drop the email schedule rows or the pre-existing tenant_id from B3.

ALTER TABLE meta_report_schedules DROP COLUMN IF EXISTS send_timezone;
ALTER TABLE meta_report_schedules DROP COLUMN IF EXISTS channels;
ALTER TABLE meta_report_schedules DROP COLUMN IF EXISTS report_kind;
DROP TABLE IF EXISTS meta_verifier_results;
DELETE FROM schema_migrations WHERE version = 'b9-digest';
