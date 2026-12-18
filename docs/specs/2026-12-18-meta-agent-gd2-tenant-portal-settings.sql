-- C22: per-tenant switch for the portal "agent summary" (/client/meta/agent-summary).
-- Default FALSE: a tenant without a row, or with FALSE, does not show the summary. No API or UI writes this table yet; who may turn it on is an
-- open question for the owner.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(64) PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT
);

CREATE TABLE IF NOT EXISTS meta_tenant_portal_settings (
    tenant_id               UUID PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
    portal_summary_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by              TEXT
);

ALTER TABLE meta_tenant_portal_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_tenant_portal_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_meta_tenant_portal_settings ON meta_tenant_portal_settings;
CREATE POLICY ptt_meta_tenant_meta_tenant_portal_settings ON meta_tenant_portal_settings
    USING (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    )
    WITH CHECK (
        current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
        OR (
            COALESCE(current_setting('app.tenant_id', true), '') <> ''
            AND tenant_id::text = current_setting('app.tenant_id', true)
        )
    );

INSERT INTO schema_migrations (version, description)
VALUES ('c22-tenant-portal-settings', 'per-tenant portal agent summary switch, default off')
ON CONFLICT (version) DO NOTHING;
