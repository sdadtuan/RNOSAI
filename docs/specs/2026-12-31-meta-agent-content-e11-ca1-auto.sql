-- Content Agent E11 (TC.14): conditional CA1 auto-approval.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Does not change GĐ3 policies, grants, ads CR, preflight, kill_switches or circuit_breakers.
-- Does not GRANT. Does not assign anyone.
-- Caps content_ca1_auto:view, content_ca1_auto:manage and content_ca1_auto:quick_takedown are proposals.
-- Requires: content-e10-insights-boost (E10).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e10-insights-boost') THEN
    RAISE EXCEPTION 'content-e11-ca1-auto needs content-e10-insights-boost (E10) first';
  END IF;
  IF to_regclass('public.content_auto_approvals') IS NULL
     OR to_regclass('public.content_trust_scores') IS NULL
     OR to_regclass('public.content_post_requests') IS NULL THEN
    RAISE EXCEPTION 'content-e11-ca1-auto needs content_auto_approvals, content_trust_scores and content_post_requests';
  END IF;
  IF to_regclass('public.tenant_role_templates') IS NULL THEN
    RAISE EXCEPTION 'content-e11-ca1-auto needs tenant_role_templates';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e11-ca1-auto') THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'content_post_requests' AND column_name = 'quick_takedown'
    ) THEN
      RAISE EXCEPTION 'content-e11-ca1-auto: column(s) already exist without this migration';
    END IF;
  END IF;
END $$;

ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS decision TEXT;
ALTER TABLE content_auto_approvals ADD COLUMN IF NOT EXISTS failed_conditions JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE content_auto_approvals DROP CONSTRAINT IF EXISTS content_auto_approvals_mode_check;
ALTER TABLE content_auto_approvals
  ADD CONSTRAINT content_auto_approvals_mode_check
  CHECK (mode IS NULL OR mode IN ('shadow', 'auto'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'content_auto_approvals_decision_check'
  ) THEN
    ALTER TABLE content_auto_approvals
      ADD CONSTRAINT content_auto_approvals_decision_check
      CHECK (decision IS NULL OR decision IN ('approved', 'not_auto'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS content_auto_approvals_auto_once
  ON content_auto_approvals (tenant_id, approval_id)
  WHERE mode = 'auto' AND approval_id IS NOT NULL;

ALTER TABLE content_trust_scores ADD COLUMN IF NOT EXISTS disabled_reason TEXT;
ALTER TABLE content_trust_scores ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
ALTER TABLE content_trust_scores ADD COLUMN IF NOT EXISTS reenabled_by TEXT;
ALTER TABLE content_trust_scores ADD COLUMN IF NOT EXISTS reenabled_at TIMESTAMPTZ;
ALTER TABLE content_trust_scores ADD COLUMN IF NOT EXISTS window_start TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS content_trust_scores_template_once
  ON content_trust_scores (tenant_id, client_id, template_id)
  WHERE template_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS content_trust_scores_pillar_once
  ON content_trust_scores (tenant_id, client_id, pillar_id)
  WHERE template_id IS NULL AND pillar_id IS NOT NULL;

ALTER TABLE content_post_requests ADD COLUMN IF NOT EXISTS quick_takedown BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE content_post_requests DROP CONSTRAINT IF EXISTS content_post_requests_decider_differs;
ALTER TABLE content_post_requests
  ADD CONSTRAINT content_post_requests_decider_differs
  CHECK (decided_by IS NULL OR decided_by <> requested_by OR quick_takedown);

CREATE UNIQUE INDEX IF NOT EXISTS content_post_requests_quick_once
  ON content_post_requests (tenant_id, job_id)
  WHERE quick_takedown AND status NOT IN ('REJECTED', 'CANCELLED', 'FAILED');

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_auto_approvals', 'content_trust_scores']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e11_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING ('
      || 'tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''') '
      || 'AND ('
      || 'NULLIF(current_setting(''app.client_id'', true), '''') IS NULL '
      || 'OR client_id::text = current_setting(''app.client_id'', true)'
      || ')'
      || ') '
      || 'WITH CHECK ('
      || 'tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''') '
      || 'AND ('
      || 'NULLIF(current_setting(''app.client_id'', true), '''') IS NULL '
      || 'OR client_id::text = current_setting(''app.client_id'', true)'
      || ')'
      || ')',
      'ptt_content_e11_' || tbl, tbl
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS ptt_content_tenant_content_auto_approvals ON content_auto_approvals;
DROP POLICY IF EXISTS ptt_content_tenant_content_trust_scores ON content_trust_scores;

UPDATE tenant_role_templates
   SET caps = caps || '["content_ca1_auto:view"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
   AND NOT (caps @> '["content_ca1_auto:view"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_ca1_auto:manage"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'editor')
   AND NOT (caps @> '["content_ca1_auto:manage"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_ca1_auto:quick_takedown"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
   AND NOT (caps @> '["content_ca1_auto:quick_takedown"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e11-ca1-auto', 'Content Agent E11: conditional CA1 auto-approval, trust scores, quick takedown')
ON CONFLICT (version) DO NOTHING;

COMMIT;
