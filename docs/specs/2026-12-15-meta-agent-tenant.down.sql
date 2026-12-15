-- B3 down for the nullable tenant migration. Drops policies, tenant_id, and tenants.
-- Run the NOT NULL down script first if that migration was applied.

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
  FOREACH tbl IN ARRAY tables
  LOOP
    IF to_regclass('public.' || tbl) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'ptt_meta_tenant_' || tbl, tbl);
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP INDEX IF EXISTS %I', 'idx_' || tbl || '_tenant_id');
    EXECUTE format('ALTER TABLE %I DROP COLUMN IF EXISTS tenant_id', tbl);
  END LOOP;
END $$;

DROP TABLE IF EXISTS tenants;

DELETE FROM schema_migrations WHERE version = 'b3-tenant-nullable';
