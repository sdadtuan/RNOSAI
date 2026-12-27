-- Content Agent E10 (TC.10): organic insights, boost proposals, sac_decisions.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Does not change GĐ3 policies, grants, ads CR, preflight, kill_switches or circuit_breakers.
-- Does not GRANT. Does not assign anyone.
-- Caps content_insights:view and content_boost:propose are proposals.
-- Requires: content-e9-safety-takedown (E9).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e9-safety-takedown') THEN
    RAISE EXCEPTION 'content-e10-insights-boost needs content-e9-safety-takedown (E9) first';
  END IF;
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.clients') IS NULL THEN
    RAISE EXCEPTION 'content-e10-insights-boost needs tenants and clients';
  END IF;
  IF to_regclass('public.tenant_role_templates') IS NULL THEN
    RAISE EXCEPTION 'content-e10-insights-boost needs tenant_role_templates';
  END IF;
  IF to_regclass('public.publish_jobs') IS NULL
     OR to_regclass('public.publish_targets') IS NULL THEN
    RAISE EXCEPTION 'content-e10-insights-boost needs publish_jobs and publish_targets';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e10-insights-boost') THEN
    IF to_regclass('public.content_insights') IS NOT NULL
       OR to_regclass('public.content_boost_proposals') IS NOT NULL
       OR to_regclass('public.sac_decisions') IS NOT NULL THEN
      RAISE EXCEPTION 'content-e10-insights-boost: table(s) already exist without this migration';
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS content_insights (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants (id),
    client_id           UUID NOT NULL REFERENCES clients (id),
    target_id           UUID NOT NULL,
    job_id              UUID,
    scope               TEXT NOT NULL CHECK (scope IN ('post', 'page', 'ig_account')),
    channel             TEXT NOT NULL CHECK (channel IN ('fb_page', 'ig')),
    meta_object_id      TEXT NOT NULL,
    date                DATE NOT NULL,
    metrics             JSONB NOT NULL DEFAULT '{}'::jsonb,
    metric_set_version  TEXT NOT NULL,
    fetched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, scope, meta_object_id, date),
    CONSTRAINT content_insights_target_fk
      FOREIGN KEY (tenant_id, target_id) REFERENCES publish_targets (tenant_id, id),
    CONSTRAINT content_insights_job_fk
      FOREIGN KEY (tenant_id, job_id) REFERENCES publish_jobs (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS content_boost_proposals (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                UUID NOT NULL REFERENCES tenants (id),
    client_id                UUID NOT NULL REFERENCES clients (id),
    job_id                   UUID NOT NULL,
    target_id                UUID NOT NULL,
    meta_object_id           TEXT NOT NULL,
    pillar_id                UUID,
    objective                TEXT,
    rank_metric              TEXT,
    rank_value               NUMERIC,
    client_median            NUMERIC,
    percentile               NUMERIC,
    sample_size              INTEGER,
    status                   TEXT NOT NULL DEFAULT 'PROPOSED'
                             CHECK (status IN (
                               'PROPOSED', 'CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL',
                               'REJECTED', 'EXPIRED', 'BLOCKED', 'CANCELLED'
                             )),
    blocked_reason           TEXT,
    ad_account_id            TEXT,
    daily_budget             NUMERIC,
    duration_days            INTEGER,
    currency                 TEXT,
    cancelled_by             TEXT,
    cancelled_at             TIMESTAMPTZ,
    cancel_reason            TEXT,
    requires_ca3             BOOLEAN NOT NULL DEFAULT false,
    sac_decision_id          UUID,
    ai_disclosure_required   BOOLEAN NOT NULL DEFAULT false,
    cr_id                    UUID,
    idempotency_key          TEXT NOT NULL,
    measurement_method       TEXT,
    confidence               TEXT,
    proposed_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_by             TEXT,
    confirmed_at             TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    CONSTRAINT content_boost_proposals_job_fk
      FOREIGN KEY (tenant_id, job_id) REFERENCES publish_jobs (tenant_id, id),
    CONSTRAINT content_boost_proposals_target_fk
      FOREIGN KEY (tenant_id, target_id) REFERENCES publish_targets (tenant_id, id)
);

ALTER TABLE content_boost_proposals ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
ALTER TABLE content_boost_proposals ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE content_boost_proposals ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

DO $$
DECLARE
  status_check text;
BEGIN
  SELECT conname INTO status_check
    FROM pg_constraint
   WHERE conrelid = 'public.content_boost_proposals'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%PROPOSED%';
  IF status_check IS NOT NULL THEN
    EXECUTE format('ALTER TABLE content_boost_proposals DROP CONSTRAINT %I', status_check);
  END IF;
  ALTER TABLE content_boost_proposals
    ADD CONSTRAINT content_boost_proposals_status_check
    CHECK (status IN (
      'PROPOSED', 'CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL',
      'REJECTED', 'EXPIRED', 'BLOCKED', 'CANCELLED'
    ));
  ALTER TABLE content_boost_proposals DROP CONSTRAINT IF EXISTS content_boost_budget_finite;
  ALTER TABLE content_boost_proposals
    ADD CONSTRAINT content_boost_budget_finite
    CHECK (
      daily_budget IS NULL
      OR (daily_budget > 0 AND daily_budget = daily_budget AND daily_budget < 'Infinity'::numeric)
    );
  ALTER TABLE content_boost_proposals DROP CONSTRAINT IF EXISTS content_boost_duration_positive;
  ALTER TABLE content_boost_proposals
    ADD CONSTRAINT content_boost_duration_positive
    CHECK (duration_days IS NULL OR duration_days > 0);
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS content_boost_proposals_open_job
  ON content_boost_proposals (tenant_id, job_id)
  WHERE status IN ('PROPOSED', 'CONFIRMED', 'CR_CREATED', 'CR_PENDING_MANUAL');

CREATE TABLE IF NOT EXISTS sac_decisions (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants (id),
    client_id            UUID NOT NULL REFERENCES clients (id),
    campaign_ref         TEXT,
    draft_id             TEXT,
    category             TEXT,
    rule                 TEXT NOT NULL CHECK (rule IN (
                           'restricted_country', 'us_advertiser', 'vn_only_default_none',
                           'opt_in', 'manual', 'missing'
                         )),
    targeted_countries   JSONB NOT NULL DEFAULT '[]'::jsonb,
    matched_countries    JSONB NOT NULL DEFAULT '[]'::jsonb,
    advertiser_country   TEXT,
    list_version         TEXT,
    decided_by           TEXT NOT NULL,
    decided_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_content_insights_client_date
  ON content_insights (tenant_id, client_id, date);
CREATE INDEX IF NOT EXISTS idx_content_insights_job
  ON content_insights (tenant_id, job_id);
CREATE INDEX IF NOT EXISTS idx_content_boost_proposals_client
  ON content_boost_proposals (tenant_id, client_id, status, proposed_at);
CREATE INDEX IF NOT EXISTS idx_sac_decisions_client
  ON sac_decisions (tenant_id, client_id, decided_at);

CREATE OR REPLACE FUNCTION ptt_content_e10_row_matches_job_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  job_client uuid;
  target_client uuid;
BEGIN
  IF NEW.job_id IS NOT NULL THEN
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
  END IF;
  IF TG_TABLE_NAME <> 'sac_decisions' THEN
    SELECT t.client_id INTO target_client
      FROM publish_targets t
     WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id;
    IF target_client IS NULL THEN
      RAISE EXCEPTION '% row: target % is not visible', TG_TABLE_NAME, NEW.target_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF target_client <> NEW.client_id THEN
      RAISE EXCEPTION '% row: target belongs to another client', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ptt_content_e10_sac_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'sac_decisions is append-only'
    USING ERRCODE = 'check_violation';
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['content_insights', 'content_boost_proposals', 'sac_decisions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e10_' || tbl, tbl);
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
      'ptt_content_e10_' || tbl, tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_content_insights_job_target ON content_insights;
CREATE TRIGGER trg_content_insights_job_target
  BEFORE INSERT OR UPDATE OF client_id, job_id, target_id, tenant_id ON content_insights
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e10_row_matches_job_target();

DROP TRIGGER IF EXISTS trg_content_boost_proposals_job_target ON content_boost_proposals;
CREATE TRIGGER trg_content_boost_proposals_job_target
  BEFORE INSERT OR UPDATE OF client_id, job_id, target_id, tenant_id ON content_boost_proposals
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e10_row_matches_job_target();

DROP TRIGGER IF EXISTS trg_sac_decisions_append_only ON sac_decisions;
CREATE TRIGGER trg_sac_decisions_append_only
  BEFORE UPDATE OR DELETE ON sac_decisions
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e10_sac_append_only();

UPDATE tenant_role_templates
   SET caps = caps || '["content_insights:view"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
   AND NOT (caps @> '["content_insights:view"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_boost:propose"]'::jsonb
 WHERE role_code IN ('admin_tenant', 'editor', 'account_manager')
   AND NOT (caps @> '["content_boost:propose"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e10-insights-boost', 'Content Agent E10: organic insights, boost proposals, sac_decisions')
ON CONFLICT (version) DO NOTHING;

COMMIT;
