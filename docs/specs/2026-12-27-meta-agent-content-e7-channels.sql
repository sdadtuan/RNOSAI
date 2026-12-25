-- Content Agent E7 (TC.7): meta_connections + publish_targets, AUD-33 channel connect.
-- The file opens its own transaction, so `psql -f` without `-1` is still atomic.
-- Creates two new tables. Does not GRANT. Does not assign anyone.
-- Caps content_channel:view and content_channel:manage are proposals for admin_tenant only.
-- Requires: content-e6-approval (E6).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e6-approval') THEN
    RAISE EXCEPTION 'content-e7-channels needs content-e6-approval (E6) first';
  END IF;
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.clients') IS NULL THEN
    RAISE EXCEPTION 'content-e7-channels needs tenants and clients';
  END IF;
  IF to_regclass('public.tenant_role_templates') IS NULL THEN
    RAISE EXCEPTION 'content-e7-channels needs tenant_role_templates';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 'content-e7-channels') THEN
    IF to_regclass('public.meta_connections') IS NOT NULL
       OR to_regclass('public.publish_targets') IS NOT NULL THEN
      RAISE EXCEPTION 'content-e7-channels: table(s) already exist without this migration';
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS meta_connections (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants (id),
    client_id             UUID NOT NULL REFERENCES clients (id),
    login_type            TEXT NOT NULL CHECK (login_type IN ('unified', 'fb_login_business')),
    config_id             TEXT,
    client_business_id    TEXT,
    token_encrypted       BYTEA,
    token_expires_at      TIMESTAMPTZ,
    assets                JSONB NOT NULL DEFAULT '{}'::jsonb,
    granted_permissions   JSONB NOT NULL DEFAULT '[]'::jsonb,
    status                TEXT NOT NULL CHECK (status IN ('unverified', 'connected', 'error', 'disconnected')),
    last_error_code       TEXT,
    connected_by          TEXT,
    connected_at          TIMESTAMPTZ,
    last_checked_at       TIMESTAMPTZ,
    disconnected_at       TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS publish_targets (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants (id),
    client_id             UUID NOT NULL REFERENCES clients (id),
    connection_id         UUID NOT NULL,
    channel               TEXT NOT NULL CHECK (channel IN ('fb_page', 'ig')),
    page_id               TEXT,
    ig_user_id            TEXT,
    display_name          TEXT,
    account_type          TEXT,
    login_type            TEXT NOT NULL CHECK (login_type IN ('unified', 'fb_login_business')),
    granted_permissions   JSONB NOT NULL DEFAULT '[]'::jsonb,
    page_tasks            JSONB NOT NULL DEFAULT '[]'::jsonb,
    ppa_status            TEXT NOT NULL DEFAULT 'unknown'
                          CHECK (ppa_status IN ('unknown', 'not_required', 'required', 'completed', 'unverified')),
    page_token_encrypted  BYTEA,
    status                TEXT NOT NULL CHECK (status IN ('unverified', 'connected', 'ineligible', 'error', 'disconnected')),
    last_error_code       TEXT,
    last_checked_at       TIMESTAMPTZ,
    created_by            TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    disconnected_at       TIMESTAMPTZ,
    UNIQUE (tenant_id, id),
    CONSTRAINT publish_targets_connection_fk
      FOREIGN KEY (tenant_id, connection_id) REFERENCES meta_connections (tenant_id, id),
    CONSTRAINT publish_targets_channel_ids_check CHECK (
      (channel = 'fb_page' AND page_id IS NOT NULL AND ig_user_id IS NULL)
      OR (channel = 'ig' AND ig_user_id IS NOT NULL)
    ),
    CONSTRAINT publish_targets_login_channel_check CHECK (
      (channel = 'fb_page' AND login_type = 'fb_login_business')
      OR (channel = 'ig' AND login_type = 'unified')
    ),
    CONSTRAINT publish_targets_account_type_check CHECK (
      account_type IS NULL
      OR (channel = 'fb_page' AND account_type = 'PAGE')
      OR (channel = 'ig' AND account_type IN ('BUSINESS', 'CREATOR'))
      OR (status IN ('ineligible', 'error', 'disconnected', 'unverified'))
    )
);

CREATE INDEX IF NOT EXISTS idx_meta_connections_tenant_client
  ON meta_connections (tenant_id, client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_publish_targets_tenant_client
  ON publish_targets (tenant_id, client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_publish_targets_connection
  ON publish_targets (tenant_id, connection_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_publish_targets_live_page
  ON publish_targets (tenant_id, page_id)
  WHERE page_id IS NOT NULL AND status <> 'disconnected';
CREATE UNIQUE INDEX IF NOT EXISTS uq_publish_targets_live_ig
  ON publish_targets (tenant_id, ig_user_id)
  WHERE ig_user_id IS NOT NULL AND status <> 'disconnected';

CREATE OR REPLACE FUNCTION ptt_content_e7_target_matches_connection() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  src_client uuid;
  src_login text;
BEGIN
  SELECT c.client_id, c.login_type INTO src_client, src_login
    FROM meta_connections c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.connection_id;
  IF src_client IS NULL THEN
    RAISE EXCEPTION 'publish_targets row: connection % is not visible', NEW.connection_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF src_client <> NEW.client_id THEN
    RAISE EXCEPTION 'publish_targets row: connection belongs to another client'
      USING ERRCODE = 'check_violation';
  END IF;
  IF src_login <> NEW.login_type THEN
    RAISE EXCEPTION 'publish_targets row: login_type must match the source connection'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['meta_connections', 'publish_targets']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_content_e7_' || tbl, tbl);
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
      'ptt_content_e7_' || tbl, tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || tbl || '_tenant_from_client', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF client_id, tenant_id ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION ptt_content_tenant_from_client()',
      'trg_' || tbl || '_tenant_from_client', tbl
    );
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_publish_targets_connection_match ON publish_targets;
CREATE TRIGGER trg_publish_targets_connection_match
  BEFORE INSERT OR UPDATE OF client_id, connection_id, login_type, tenant_id
  ON publish_targets
  FOR EACH ROW EXECUTE FUNCTION ptt_content_e7_target_matches_connection();

UPDATE tenant_role_templates
   SET caps = caps || '["content_channel:view"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_channel:view"]'::jsonb);

UPDATE tenant_role_templates
   SET caps = caps || '["content_channel:manage"]'::jsonb
 WHERE role_code = 'admin_tenant'
   AND NOT (caps @> '["content_channel:manage"]'::jsonb);

INSERT INTO schema_migrations (version, description)
VALUES ('content-e7-channels', 'Content Agent E7: meta_connections, publish_targets, channel connect caps')
ON CONFLICT (version) DO NOTHING;

COMMIT;
