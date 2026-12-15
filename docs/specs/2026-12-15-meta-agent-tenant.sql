-- B3 up: tenants, nullable tenant_id, backfill, RLS.
-- The platform tenant id is current_setting('app.default_tenant_id'), set by the
-- apply script from PTT_META_AGENT_DEFAULT_TENANT_ID. It is not a customer id.
--
-- RLS choice: the app role owns these tables, and table owners bypass RLS unless
-- FORCE ROW LEVEL SECURITY is set. A separate login role is not created here.
-- FORCE makes the owner subject to the policy. When app.meta_tenant_rls is not
-- 'on', the policy is true for every row. When it is 'on', the row tenant_id
-- must equal app.tenant_id. An empty setting matches nothing.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS tenants (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'active',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY[
    'clients',
    'client_channel_accounts',
    'daily_performance',
    'meta_alerts',
    'campaign_write_requests',
    'meta_report_schedules'
  ];
BEGIN
  IF COALESCE(current_setting('app.default_tenant_id', true), '') = '' THEN
    RAISE EXCEPTION 'app.default_tenant_id is required (PTT_META_AGENT_DEFAULT_TENANT_ID)';
  END IF;

  INSERT INTO tenants (id, name, status)
  VALUES (current_setting('app.default_tenant_id')::uuid, 'PTT', 'active')
  ON CONFLICT (id) DO NOTHING;

  FOREACH tbl IN ARRAY tables
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants (id)',
      tbl
    );
    EXECUTE format(
      'UPDATE %I SET tenant_id = current_setting(''app.default_tenant_id'')::uuid WHERE tenant_id IS NULL',
      tbl
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id)',
      'idx_' || tbl || '_tenant_id',
      tbl
    );
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      || 'USING ('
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
VALUES ('b3-tenant-nullable', 'tenants, nullable tenant_id, RLS pass-through unless app.meta_tenant_rls=on')
ON CONFLICT (version) DO NOTHING;
