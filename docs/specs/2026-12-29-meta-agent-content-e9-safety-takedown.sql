-- Content Agent E9 (TC.9): K6, CB-12, content_kill_actions, content_post_requests.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Opens CHECK constraints on meta_kill_switches.level and meta_circuit_breakers.breaker_code.
-- Does not change GĐ3 policies, grants, triggers or indexes. Does not GRANT. Does not assign anyone.
-- Caps content_kill:*, content_breaker:reset, content_post:* are proposals.
-- Requires: content-e8-publish-queue (E8).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e8-publish-queue') THEN
    RAISE EXCEPTION 'content-e9-safety-takedown needs content-e8-publish-queue (E8) first';
  END IF;
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.clients') IS NULL THEN
    RAISE EXCEPTION 'content-e9-safety-takedown needs tenants and clients';
  END IF;
  IF to_regclass('public.tenant_role_templates') IS NULL THEN
    RAISE EXCEPTION 'content-e9-safety-takedown needs tenant_role_templates';
  END IF;
  IF to_regclass('public.publish_jobs') IS NULL
     OR to_regclass('public.meta_kill_switches') IS NULL
     OR to_regclass('public.meta_circuit_breakers') IS NULL THEN
    RAISE EXCEPTION 'content-e9-safety-takedown needs publish_jobs, meta_kill_switches and meta_circuit_breakers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e9-safety-takedown') THEN
    IF to_regclass('public.content_kill_actions') IS NOT NULL
       OR to_regclass('public.content_post_requests') IS NOT NULL THEN
      RAISE EXCEPTION 'content-e9-safety-takedown: table(s) already exist without this migration';
    END IF;
  END IF;
END $$;

DO $$
DECLARE
  kill_con text;
  breaker_con text;
BEGIN
  SELECT c.conname INTO kill_con
    FROM pg_constraint c
   WHERE c.conrelid = 'public.meta_kill_switches'::regclass
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) ILIKE '%level%'
     AND pg_get_constraintdef(c.oid) ILIKE '%K0%'
   LIMIT 1;
  IF kill_con IS NULL THEN
    RAISE EXCEPTION 'content-e9-safety-takedown: meta_kill_switches.level CHECK not found';
  END IF;
  EXECUTE format('ALTER TABLE meta_kill_switches DROP CONSTRAINT %I', kill_con);
  ALTER TABLE meta_kill_switches
    ADD CONSTRAINT meta_kill_switches_level_check
    CHECK (level IN ('K0', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6'));

  SELECT c.conname INTO breaker_con
    FROM pg_constraint c
   WHERE c.conrelid = 'public.meta_circuit_breakers'::regclass
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) ILIKE '%breaker_code%'
     AND pg_get_constraintdef(c.oid) ILIKE '%CB-01%'
   LIMIT 1;
  IF breaker_con IS NULL THEN
    RAISE EXCEPTION 'content-e9-safety-takedown: meta_circuit_breakers.breaker_code CHECK not found';
  END IF;
  EXECUTE format('ALTER TABLE meta_circuit_breakers DROP CONSTRAINT %I', breaker_con);
  ALTER TABLE meta_circuit_breakers
    ADD CONSTRAINT meta_circuit_breakers_breaker_code_check
    CHECK (breaker_code IN (
      'CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06',
      'CB-07', 'CB-08', 'CB-09', 'CB-10', 'CB-11', 'CB-12'
    ));
END $$;

CREATE TABLE IF NOT EXISTS content_kill_actions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants (id),
    client_id           UUID NOT NULL REFERENCES clients (id),
    job_id              UUID NOT NULL,
    target_id           UUID NOT NULL,
    kill_level          TEXT NOT NULL CHECK (kill_level IN ('K0', 'K1', 'K2', 'K6')),
    kill_switch_id      UUID,
    category            TEXT NOT NULL CHECK (category IN (
                          'stopped_internal', 'cancelled_on_meta', 'cancel_failed',
                          'published_during_kill', 'cancel_unsupported'
                        )),
    meta_object_id      TEXT,
    planned_at          TIMESTAMPTZ,
    kill_activated_at   TIMESTAMPTZ NOT NULL,
    action_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    error_code          TEXT,
    detail              TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CONSTRAINT content_kill_actions_job_fk
      FOREIGN KEY (tenant_id, job_id) REFERENCES publish_jobs (tenant_id, id),
    CONSTRAINT content_kill_actions_once
      UNIQUE (tenant_id, job_id, kill_level, kill_activated_at, category)
);

CREATE TABLE IF NOT EXISTS content_post_requests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants (id),
    client_id           UUID NOT NULL REFERENCES clients (id),
    job_id              UUID NOT NULL,
    target_id           UUID NOT NULL,
    meta_object_id      TEXT NOT NULL,
    action              TEXT NOT NULL CHECK (action IN ('post_delete', 'post_caption_edit', 'ai_disclosure_remove')),
    risk_level          TEXT NOT NULL DEFAULT 'R3' CHECK (risk_level = 'R3'),
    never_auto          BOOLEAN NOT NULL DEFAULT true CHECK (never_auto),
    status              TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
                        CHECK (status IN (
                          'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'EXECUTING',
                          'DONE', 'FAILED', 'MANUAL_REQUIRED', 'CANCELLED'
                        )),
    reason              TEXT NOT NULL,
    proposed_caption    TEXT,
    requested_by        TEXT NOT NULL,
    requested_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_by          TEXT,
    decided_at          TIMESTAMPTZ,
    decision_note       TEXT,
    executed_at         TIMESTAMPTZ,
    result_code         TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CONSTRAINT content_post_requests_job_fk
      FOREIGN KEY (tenant_id, job_id) REFERENCES publish_jobs (tenant_id, id),
    CONSTRAINT content_post_requests_decider_differs
      CHECK (decided_by IS NULL OR decided_by <> requested_by)
);

CREATE INDEX IF NOT EXISTS idx_content_kill_actions_job
  ON content_kill_actions (tenant_id, job_id, action_at);
CREATE INDEX IF NOT EXISTS idx_content_kill_actions_client
  ON content_kill_actions (tenant_id, client_id, action_at);
CREATE INDEX IF NOT EXISTS idx_content_post_requests_status
  ON content_post_requests (tenant_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_content_post_requests_job
  ON content_post_requests (tenant_id, job_id);

CREATE OR REPLACE FUNCTION ptt_content_e9_row_matches_job() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  job_client uuid;
BEGIN
  SELECT j.client_id INTO job_client
    FROM publish_jobs j
   WHERE j.tenant_id = NEW.tenant_id AND j.id = NEW.job_id;
  IF job_client IS NULL THEN
    RAISE EXCEPTION '% row: job % is not visible', TG_TABLE_NAME, NEW.job_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF job_client <> NEW.client_id THEN
    RAISE EXCEPTION '% row: job belongs to another client', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_kill_actions', 'content_post_requests']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e9_' || tbl, tbl);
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
      'ptt_content_e9_' || tbl, tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_job_match', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, job_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_e9_row_matches_job()',
      'trg_' || tbl || '_job_match', tbl
    );
  END LOOP;
END $$;

UPDATE tenant_role_templates
   SET caps = caps || '["content_kill:view"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
   AND NOT (caps @> '["content_kill:view"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_kill:activate"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
   AND NOT (caps @> '["content_kill:activate"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_kill:deactivate"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver')
   AND NOT (caps @> '["content_kill:deactivate"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_breaker:reset"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_breaker:reset"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_post:request"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'editor', 'account_manager')
   AND NOT (caps @> '["content_post:request"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_post:execute"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver')
   AND NOT (caps @> '["content_post:execute"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e9-safety-takedown', 'Content Agent E9: K6, CB-12, kill actions, R3 post requests')
ON CONFLICT (version) DO NOTHING;

COMMIT;
