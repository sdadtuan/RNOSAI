-- Meta Agent feature-flag admin. Default OFF: this file inserts no enabled flag rows.
-- Requires tenants. Does not GRANT. Application role stays NOSUPERUSER NOBYPASSRLS.
-- Version length 18.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.tenants') IS NULL THEN
    RAISE EXCEPTION 'meta-feature-flags needs tenants';
  END IF;
  IF to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'meta-feature-flags needs schema_migrations';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS feature_flag_states (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants (id),
  flag_name         TEXT NOT NULL,
  scope             TEXT NOT NULL DEFAULT 'tenant',
  enabled           BOOLEAN NOT NULL DEFAULT FALSE,
  config_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  attestations_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by        TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_reason       TEXT,
  CONSTRAINT feature_flag_states_scope_chk CHECK (scope IN ('platform', 'tenant')),
  CONSTRAINT feature_flag_states_name_chk CHECK (char_length(flag_name) BETWEEN 3 AND 120),
  CONSTRAINT feature_flag_states_tenant_flag_scope_key UNIQUE (tenant_id, flag_name, scope)
);

CREATE TABLE IF NOT EXISTS feature_flag_audit_log (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL REFERENCES tenants (id),
  flag_name              TEXT NOT NULL,
  action                 TEXT NOT NULL,
  old_state              JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state              JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id          TEXT NOT NULL,
  actor_email            TEXT,
  reason                 TEXT NOT NULL,
  typed_confirmation     TEXT,
  prerequisites_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT feature_flag_audit_action_chk CHECK (action IN ('toggle', 'config_update', 'attestation')),
  CONSTRAINT feature_flag_audit_reason_chk CHECK (char_length(btrim(reason)) >= 5)
);

CREATE INDEX IF NOT EXISTS feature_flag_states_tenant_idx
  ON feature_flag_states (tenant_id, flag_name);
CREATE INDEX IF NOT EXISTS feature_flag_audit_tenant_created_idx
  ON feature_flag_audit_log (tenant_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.ptt_feature_flag_audit_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'feature_flag_audit_log is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_feature_flag_audit_append_only ON feature_flag_audit_log;
CREATE TRIGGER trg_feature_flag_audit_append_only
  BEFORE UPDATE OR DELETE ON feature_flag_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.ptt_feature_flag_audit_append_only();

ALTER TABLE feature_flag_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flag_states FORCE ROW LEVEL SECURITY;
ALTER TABLE feature_flag_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flag_audit_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ptt_feature_flag_states_tenant ON feature_flag_states;
CREATE POLICY ptt_feature_flag_states_tenant ON feature_flag_states
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS ptt_feature_flag_audit_tenant ON feature_flag_audit_log;
CREATE POLICY ptt_feature_flag_audit_tenant ON feature_flag_audit_log
  USING (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id::text = NULLIF(current_setting('app.tenant_id', true), ''));

INSERT INTO schema_migrations (version, description)
VALUES ('meta-feature-flags', 'Meta Agent feature flag states and append-only audit with strict tenant RLS')
ON CONFLICT (version) DO NOTHING;

COMMIT;
