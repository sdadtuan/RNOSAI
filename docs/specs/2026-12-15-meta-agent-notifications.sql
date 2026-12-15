-- B7 up: notification outbox, portal notices, Zalo recipients.
-- Requires tenants from B3. Payload must already be masked before insert.
-- zalo_ref is stored encrypted. The webhook URL is not stored in this table.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS notification_outbox (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL REFERENCES tenants (id),
    alert_id    UUID,
    channel     TEXT NOT NULL,
    recipient   TEXT NOT NULL,
    payload     JSONB NOT NULL,
    dedupe_key  TEXT NOT NULL,
    group_key   TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    sent_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, group_key, channel, recipient)
);

CREATE TABLE IF NOT EXISTS client_notifications (
    id          UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL REFERENCES tenants (id),
    client_id   UUID,
    alert_type  TEXT NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS zalo_recipients (
    id                  UUID PRIMARY KEY,
    tenant_id           UUID NOT NULL REFERENCES tenants (id),
    user_id             TEXT NOT NULL,
    zalo_ref_encrypted  TEXT NOT NULL,
    consented_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, user_id)
);

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY['notification_outbox', 'client_notifications', 'zalo_recipients'];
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
VALUES ('b7-notifications', 'notification outbox, portal notices, zalo recipients')
ON CONFLICT (version) DO NOTHING;
