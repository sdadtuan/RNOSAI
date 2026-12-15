-- B4 down: drop the audit table (and its trigger), then the function.

DROP TABLE IF EXISTS meta_agent_audit_log;
DROP FUNCTION IF EXISTS ptt_meta_audit_log_no_change();
DELETE FROM schema_migrations WHERE version = 'b4-audit-log';
