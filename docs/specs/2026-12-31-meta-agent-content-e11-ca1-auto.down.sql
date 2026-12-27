-- Content Agent E11 down. One DO block, so `psql -f` without `-1` cannot drop objects after the check raises.
-- Lifts FORCE temporarily to count rows, then restores FORCE if the down is refused.
-- Refuses while any mode=auto row, quick-takedown row, or E11 column data remains.

BEGIN;

DO $$
DECLARE
  used bigint;
  restored jsonb;
  forced_auto boolean;
  forced_trust boolean;
  forced_req boolean;
  role text;
BEGIN
  IF to_regclass('public.content_auto_approvals') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_auto FROM pg_class WHERE oid = 'public.content_auto_approvals'::regclass;
    ALTER TABLE content_auto_approvals NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.content_trust_scores') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_trust FROM pg_class WHERE oid = 'public.content_trust_scores'::regclass;
    ALTER TABLE content_trust_scores NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.content_post_requests') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO forced_req FROM pg_class WHERE oid = 'public.content_post_requests'::regclass;
    ALTER TABLE content_post_requests NO FORCE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.content_auto_approvals') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'content_auto_approvals' AND column_name = 'decision'
     ) THEN
    EXECUTE $q$SELECT count(*) FROM content_auto_approvals WHERE mode = 'auto' OR decision IS NOT NULL$q$ INTO used;
    IF used > 0 THEN
      IF forced_auto THEN ALTER TABLE content_auto_approvals FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_trust_scores') IS NOT NULL AND forced_trust THEN
        ALTER TABLE content_trust_scores FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_post_requests') IS NOT NULL AND forced_req THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e11-ca1-auto down: % auto-approval row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.content_post_requests') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'content_post_requests' AND column_name = 'quick_takedown'
     ) THEN
    EXECUTE 'SELECT count(*) FROM content_post_requests WHERE quick_takedown' INTO used;
    IF used > 0 THEN
      IF forced_req THEN ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_auto_approvals') IS NOT NULL AND forced_auto THEN
        ALTER TABLE content_auto_approvals FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_trust_scores') IS NOT NULL AND forced_trust THEN
        ALTER TABLE content_trust_scores FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e11-ca1-auto down: % quick takedown row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  IF to_regclass('public.content_trust_scores') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'content_trust_scores' AND column_name = 'disabled_reason'
     ) THEN
    EXECUTE $q$SELECT count(*) FROM content_trust_scores
               WHERE disabled_reason IS NOT NULL OR reenabled_by IS NOT NULL OR window_start IS NOT NULL$q$ INTO used;
    IF used > 0 THEN
      IF forced_trust THEN ALTER TABLE content_trust_scores FORCE ROW LEVEL SECURITY; END IF;
      IF to_regclass('public.content_auto_approvals') IS NOT NULL AND forced_auto THEN
        ALTER TABLE content_auto_approvals FORCE ROW LEVEL SECURITY;
      END IF;
      IF to_regclass('public.content_post_requests') IS NOT NULL AND forced_req THEN
        ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
      END IF;
      RAISE EXCEPTION 'content-e11-ca1-auto down: % trust-score row(s) remain; refusing to roll back', used;
    END IF;
  END IF;

  DROP INDEX IF EXISTS content_auto_approvals_auto_once;
  DROP INDEX IF EXISTS content_trust_scores_template_once;
  DROP INDEX IF EXISTS content_trust_scores_pillar_once;
  DROP INDEX IF EXISTS content_post_requests_quick_once;

  IF to_regclass('public.content_auto_approvals') IS NOT NULL THEN
    DROP POLICY IF EXISTS ptt_content_e11_content_auto_approvals ON content_auto_approvals;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'content_auto_approvals' AND policyname = 'ptt_content_tenant_content_auto_approvals') THEN
      CREATE POLICY ptt_content_tenant_content_auto_approvals ON content_auto_approvals
        USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
        WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
    END IF;
    ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_decision_check;
    ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_mode_check;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_mode_check') THEN
      ALTER TABLE content_auto_approvals
        ADD CONSTRAINT content_auto_approvals_mode_check
        CHECK (mode IS NULL OR mode IN ('shadow'));
    END IF;
    ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS failed_conditions;
    ALTER TABLE content_auto_approvals DROP COLUMN IF EXISTS decision;
    IF forced_auto THEN
      ALTER TABLE content_auto_approvals FORCE ROW LEVEL SECURITY;
    END IF;
  END IF;

  IF to_regclass('public.content_trust_scores') IS NOT NULL THEN
    DROP POLICY IF EXISTS ptt_content_e11_content_trust_scores ON content_trust_scores;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'content_trust_scores' AND policyname = 'ptt_content_tenant_content_trust_scores') THEN
      CREATE POLICY ptt_content_tenant_content_trust_scores ON content_trust_scores
        USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
        WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));
    END IF;
    ALTER TABLE content_trust_scores DROP COLUMN IF EXISTS window_start;
    ALTER TABLE content_trust_scores DROP COLUMN IF EXISTS reenabled_at;
    ALTER TABLE content_trust_scores DROP COLUMN IF EXISTS reenabled_by;
    ALTER TABLE content_trust_scores DROP COLUMN IF EXISTS disabled_at;
    ALTER TABLE content_trust_scores DROP COLUMN IF EXISTS disabled_reason;
    IF forced_trust THEN
      ALTER TABLE content_trust_scores FORCE ROW LEVEL SECURITY;
    END IF;
  END IF;

  IF to_regclass('public.content_post_requests') IS NOT NULL THEN
    ALTER TABLE content_post_requests DROP CONSTRAINT IF EXISTS content_post_requests_decider_differs;
    ALTER TABLE content_post_requests
      ADD CONSTRAINT content_post_requests_decider_differs
      CHECK (decided_by IS NULL OR decided_by <> requested_by);
    ALTER TABLE content_post_requests DROP COLUMN IF EXISTS quick_takedown;
    IF forced_req THEN
      ALTER TABLE content_post_requests FORCE ROW LEVEL SECURITY;
    END IF;
  END IF;

  FOREACH role IN ARRAY ARRAY['admin_tenant', 'approver', 'editor', 'account_manager']
  LOOP
    IF EXISTS (SELECT 1 FROM tenant_role_templates WHERE role_code = role) THEN
      SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
        INTO restored
        FROM tenant_role_templates,
             jsonb_array_elements(caps) WITH ORDINALITY
       WHERE role_code = role
         AND value #>> '{}' NOT IN (
           'content_ca1_auto:view', 'content_ca1_auto:manage', 'content_ca1_auto:quick_takedown'
         );
      UPDATE tenant_role_templates SET caps = restored WHERE role_code = role;
    END IF;
  END LOOP;

  DELETE FROM schema_migrations WHERE version = 'content-e11-ca1-auto';
END $$;

COMMIT;
