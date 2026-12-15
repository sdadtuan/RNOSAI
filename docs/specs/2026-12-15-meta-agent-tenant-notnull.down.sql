-- B3 down: make tenant_id nullable again. Does not drop the column or the tenant rows.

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
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = tbl AND column_name = 'tenant_id'
    ) THEN
      EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id DROP NOT NULL', tbl);
    END IF;
  END LOOP;
END $$;

DELETE FROM schema_migrations WHERE version = 'b3-tenant-notnull';
