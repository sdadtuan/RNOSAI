-- Down for meta-feature-flags. Drops the new tables only. Does not touch other Meta Agent objects.

BEGIN;

DROP TRIGGER IF EXISTS trg_feature_flag_audit_append_only ON feature_flag_audit_log;
DROP FUNCTION IF EXISTS public.ptt_feature_flag_audit_append_only();
DROP TABLE IF EXISTS feature_flag_audit_log;
DROP TABLE IF EXISTS feature_flag_states;
DELETE FROM schema_migrations WHERE version = 'meta-feature-flags';

COMMIT;
