-- Content Agent E8 (TC.8): publish_jobs + publish_attempts.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Creates two new tables. Does not GRANT. Does not assign anyone.
-- Caps content_publish:view and content_publish:manage are proposals for admin_tenant only.
-- Requires: content-e7-channels (E7).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e7-channels') THEN
    RAISE EXCEPTION 'content-e8-publish-queue needs content-e7-channels (E7) first';
  END IF;
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.clients') IS NULL THEN
    RAISE EXCEPTION 'content-e8-publish-queue needs tenants and clients';
  END IF;
  IF to_regclass('public.tenant_role_templates') IS NULL THEN
    RAISE EXCEPTION 'content-e8-publish-queue needs tenant_role_templates';
  END IF;
  IF to_regclass('public.content_items') IS NULL
     OR to_regclass('public.content_approvals') IS NULL
     OR to_regclass('public.publish_targets') IS NULL THEN
    RAISE EXCEPTION 'content-e8-publish-queue needs content_items, content_approvals and publish_targets';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e8-publish-queue') THEN
    IF to_regclass('public.publish_jobs') IS NOT NULL
       OR to_regclass('public.publish_attempts') IS NOT NULL THEN
      RAISE EXCEPTION 'content-e8-publish-queue: table(s) already exist without this migration';
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS publish_jobs (
    id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                     UUID NOT NULL REFERENCES tenants (id),
    client_id                     UUID NOT NULL REFERENCES clients (id),
    content_item_id               UUID NOT NULL,
    variant_id                    UUID,
    approval_id                   UUID NOT NULL,
    approval_fingerprint          TEXT NOT NULL,
    target_id                     UUID NOT NULL,
    channel                       TEXT NOT NULL CHECK (channel IN ('fb_page', 'ig')),
    format                        TEXT,
    planned_at                    TIMESTAMPTZ NOT NULL,
    mode                          TEXT NOT NULL CHECK (mode IN ('meta_scheduled', 'internal_publish', 'ig_two_step')),
    state                         TEXT NOT NULL DEFAULT 'QUEUED'
                                  CHECK (state IN ('QUEUED', 'META_SCHEDULED', 'CONTAINER_CREATED',
                                                   'PUBLISHED', 'CANCELLED', 'FAILED', 'ON_HOLD')),
    hold_reason                   TEXT,
    resume_state                  TEXT,
    priority                      SMALLINT NOT NULL DEFAULT 0,
    idempotency_key               TEXT NOT NULL,
    meta_object_id                TEXT,
    container_id                  TEXT,
    child_container_ids           JSONB NOT NULL DEFAULT '[]'::jsonb,
    container_created_at          TIMESTAMPTZ,
    meta_scheduled_publish_time   TIMESTAMPTZ,
    permalink                     TEXT,
    published_at                  TIMESTAMPTZ,
    delay_seconds                 INTEGER,
    ai_disclosure_required        BOOLEAN NOT NULL DEFAULT false,
    ai_disclosure_verified        BOOLEAN NOT NULL DEFAULT false,
    ai_disclosure_method          TEXT
                                  CHECK (ai_disclosure_method IS NULL
                                         OR ai_disclosure_method IN ('parameter', 'edit_then_verify', 'manual')),
    ai_disclosure_confirmed_by    TEXT,
    ai_disclosure_confirmed_at    TIMESTAMPTZ,
    attempt_count                 INTEGER NOT NULL DEFAULT 0,
    next_attempt_at               TIMESTAMPTZ,
    lease_owner                   TEXT,
    lease_expires_at              TIMESTAMPTZ,
    late_override                 BOOLEAN NOT NULL DEFAULT false,
    last_error_code               TEXT,
    cancel_reason                 TEXT,
    cancelled_by                  TEXT,
    cancelled_at                  TIMESTAMPTZ,
    created_by                    TEXT,
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    CONSTRAINT publish_jobs_item_fk
      FOREIGN KEY (tenant_id, content_item_id) REFERENCES content_items (tenant_id, id),
    CONSTRAINT publish_jobs_target_fk
      FOREIGN KEY (tenant_id, target_id) REFERENCES publish_targets (tenant_id, id),
    CONSTRAINT publish_jobs_approval_fk
      FOREIGN KEY (tenant_id, approval_id) REFERENCES content_approvals (tenant_id, id),
    CONSTRAINT publish_jobs_variant_fk
      FOREIGN KEY (tenant_id, variant_id) REFERENCES content_variants (tenant_id, id)
);

ALTER TABLE publish_jobs ADD COLUMN IF NOT EXISTS late_override BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS publish_attempts (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants (id),
    client_id             UUID NOT NULL REFERENCES clients (id),
    job_id                UUID NOT NULL,
    attempt_no            INTEGER NOT NULL,
    step                  TEXT NOT NULL,
    request_method        TEXT,
    request_path          TEXT,
    outcome               TEXT NOT NULL CHECK (outcome IN ('ok', 'retry', 'failed', 'held', 'unknown')),
    http_status           INTEGER,
    error_code            TEXT,
    meta_error_code       INTEGER,
    meta_error_subcode    INTEGER,
    started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, job_id, attempt_no, step),
    CONSTRAINT publish_attempts_job_fk
      FOREIGN KEY (tenant_id, job_id) REFERENCES publish_jobs (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_publish_jobs_live_idempotency
  ON publish_jobs (tenant_id, idempotency_key)
  WHERE state NOT IN ('CANCELLED', 'FAILED');
CREATE INDEX IF NOT EXISTS idx_publish_jobs_queue
  ON publish_jobs (tenant_id, state, next_attempt_at, planned_at);
CREATE INDEX IF NOT EXISTS idx_publish_jobs_client_planned
  ON publish_jobs (tenant_id, client_id, planned_at);
CREATE INDEX IF NOT EXISTS idx_publish_attempts_job
  ON publish_attempts (tenant_id, job_id, attempt_no);

CREATE OR REPLACE FUNCTION ptt_content_e8_job_matches_parents() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  item_client uuid;
  target_client uuid;
  approval_client uuid;
BEGIN
  SELECT i.client_id INTO item_client
    FROM content_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.content_item_id;
  IF item_client IS NULL THEN
    RAISE EXCEPTION 'publish_jobs row: content item % is not visible', NEW.content_item_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF item_client <> NEW.client_id THEN
    RAISE EXCEPTION 'publish_jobs row: content item belongs to another client'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT t.client_id INTO target_client
    FROM publish_targets t
   WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id;
  IF target_client IS NULL THEN
    RAISE EXCEPTION 'publish_jobs row: target % is not visible', NEW.target_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF target_client <> NEW.client_id THEN
    RAISE EXCEPTION 'publish_jobs row: target belongs to another client'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.client_id INTO approval_client
    FROM content_approvals a
   WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.approval_id;
  IF approval_client IS NULL THEN
    RAISE EXCEPTION 'publish_jobs row: approval % is not visible', NEW.approval_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF approval_client <> NEW.client_id THEN
    RAISE EXCEPTION 'publish_jobs row: approval belongs to another client'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ptt_content_e8_attempt_matches_job() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  job_client uuid;
BEGIN
  SELECT j.client_id INTO job_client
    FROM publish_jobs j
   WHERE j.tenant_id = NEW.tenant_id AND j.id = NEW.job_id;
  IF job_client IS NULL THEN
    RAISE EXCEPTION 'publish_attempts row: job % is not visible', NEW.job_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF job_client <> NEW.client_id THEN
    RAISE EXCEPTION 'publish_attempts row: job belongs to another client'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['publish_jobs', 'publish_attempts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e8_' || tbl, tbl);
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
      'ptt_content_e8_' || tbl, tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_publish_jobs_parents_match ON publish_jobs;
CREATE TRIGGER trg_publish_jobs_parents_match
  BEFORE INSERT OR UPDATE OF client_id, content_item_id, target_id, approval_id, tenant_id
  ON publish_jobs
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e8_job_matches_parents();

DROP TRIGGER IF EXISTS trg_publish_attempts_job_match ON publish_attempts;
CREATE TRIGGER trg_publish_attempts_job_match
  BEFORE INSERT OR UPDATE OF client_id, job_id, tenant_id
  ON publish_attempts
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e8_attempt_matches_job();

UPDATE tenant_role_templates
   SET caps = caps || '["content_publish:view"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_publish:view"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_publish:manage"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_publish:manage"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e8-publish-queue', 'Content Agent E8: publish_jobs, publish_attempts, publish caps')
ON CONFLICT (version) DO NOTHING;

COMMIT;
