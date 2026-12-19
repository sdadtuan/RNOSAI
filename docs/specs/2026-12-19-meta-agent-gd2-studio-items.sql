-- C24: table behind the GĐ1 studio screens (ptt_meta/studio_api.py), reached only through the main Nest app
-- with a signed identity. Until C23 the Flask created this table itself with a text tenant_id; it no longer
-- runs any DDL at start-up.
--
-- tenant_id is a real tenant (UUID). client_id is text: clients.id is a UUID, but a row created by tenant-wide
-- staff without a client is stored with '' (whole tenant), so there is no foreign key to clients.
--
-- RLS: unlike the B3 tables there is no app.meta_tenant_rls switch. The studio sets app.tenant_id with
-- SET LOCAL in every transaction; without it (or with an empty value) no row is visible or writable.
-- FORCE makes the table owner subject to the policy too.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'meta_studio_items' AND column_name = 'tenant_id' AND data_type <> 'uuid'
  ) THEN
    RAISE EXCEPTION 'meta_studio_items already exists with a non-UUID tenant_id (old test table). Drop it in that test database first.';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS meta_studio_items (
    id          UUID PRIMARY KEY,
    screen      TEXT NOT NULL,
    tenant_id   UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    client_id   TEXT NOT NULL DEFAULT '',
    title       TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'nháp',
    created_by  TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meta_studio_items_tenant_screen ON meta_studio_items (tenant_id, screen);
CREATE INDEX IF NOT EXISTS idx_meta_studio_items_tenant_client_screen ON meta_studio_items (tenant_id, client_id, screen);

ALTER TABLE meta_studio_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_studio_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_studio_items ON meta_studio_items;
CREATE POLICY ptt_meta_tenant_meta_studio_items ON meta_studio_items
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

INSERT INTO schema_migrations (version, description)
VALUES ('c24-studio-items', 'GĐ1 studio items with tenant UUID and strict tenant RLS')
ON CONFLICT (version) DO NOTHING;
