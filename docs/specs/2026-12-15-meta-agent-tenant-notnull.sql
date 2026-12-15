-- B3 up: tenant_id NOT NULL after the nullable migration and backfill.
-- Requires app.default_tenant_id. Down drops only the NOT NULL constraint.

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

  FOREACH tbl IN ARRAY tables
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'UPDATE %I SET tenant_id = current_setting(''app.default_tenant_id'')::uuid WHERE tenant_id IS NULL',
      tbl
    );
    EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', tbl);
  END LOOP;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('b3-tenant-notnull', 'tenant_id NOT NULL on Meta tenant tables')
ON CONFLICT (version) DO NOTHING;
