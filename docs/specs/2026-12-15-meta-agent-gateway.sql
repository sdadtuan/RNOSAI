-- B5 up: read-log and ad account configuration.
-- Requires the B3 tenants table. New tables are NOT NULL on tenant_id.
-- meta_api_calls stores no token and no response body.
-- FORCE RLS because the app role owns the tables.

CREATE TABLE IF NOT EXISTS meta_api_calls (
    id            UUID PRIMARY KEY,
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    request_id    TEXT NOT NULL,
    ad_account_id TEXT NOT NULL,
    endpoint      TEXT NOT NULL,
    method        TEXT NOT NULL,
    points_est    INTEGER NOT NULL,
    error_code    TEXT,
    error_subcode TEXT,
    latency_ms    INTEGER NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_ad_account_settings (
    id                        UUID PRIMARY KEY,
    tenant_id                 UUID NOT NULL REFERENCES tenants (id),
    client_channel_account_id UUID NOT NULL,
    timezone                  TEXT,
    currency                  VARCHAR(3),
    autonomy_level            TEXT,
    policy_id                 UUID,
    hot_sync_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
    working_hours             JSONB,
    alert_recipients          JSONB,
    access_tier               TEXT,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_kpi_targets (
    id            UUID PRIMARY KEY,
    tenant_id     UUID NOT NULL REFERENCES tenants (id),
    client_id     UUID NOT NULL,
    scope         TEXT NOT NULL,
    external_id   TEXT,
    metric        TEXT,
    target_cpl    NUMERIC,
    target_cpa    NUMERIC,
    currency      VARCHAR(3),
    effective_from DATE,
    effective_to   DATE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY['meta_api_calls', 'meta_ad_account_settings', 'meta_kpi_targets'];
BEGIN
  FOREACH tbl IN ARRAY tables
  LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id)', 'idx_' || tbl || '_tenant_id', tbl);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ('
      || 'current_setting(''app.meta_tenant_rls'', true) IS DISTINCT FROM ''on'' '
      || 'OR (COALESCE(current_setting(''app.tenant_id'', true), '''') <> '''' '
      || 'AND tenant_id::text = current_setting(''app.tenant_id'', true))'
      || ') WITH CHECK ('
      || 'current_setting(''app.meta_tenant_rls'', true) IS DISTINCT FROM ''on'' '
      || 'OR (COALESCE(current_setting(''app.tenant_id'', true), '''') <> '''' '
      || 'AND tenant_id::text = current_setting(''app.tenant_id'', true))'
      || ')',
      'ptt_meta_tenant_' || tbl,
      tbl
    );
  END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('b5-gateway', 'meta_api_calls, ad account settings, kpi targets')
ON CONFLICT (version) DO NOTHING;
