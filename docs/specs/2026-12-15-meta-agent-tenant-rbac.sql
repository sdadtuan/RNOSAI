-- B4 up: role templates and per-tenant assignments.
-- Templates are the catalog. Assignments are tenant data and use the B3 RLS GUCs.
-- No person is seeded. Each tenant assigns its own users through the API.

CREATE TABLE IF NOT EXISTS tenant_role_templates (
    role_code    TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    caps         JSONB NOT NULL
);

INSERT INTO tenant_role_templates (role_code, display_name, caps) VALUES
    ('admin_tenant', 'Admin tenant', '["meta_agent:configure","meta_policy:edit","meta_killswitch:tenant","tenant_users:manage"]'),
    ('approver', 'Approver', '["meta_campaign_write:approve_high","content:approve_ca3","content:takedown","kb_source:approve"]'),
    ('media_buyer', 'Media buyer', '["meta_campaign_write:approve","meta_object:pin"]'),
    ('account_manager', 'Account manager', '["meta_intelligence:view","meta_report:send","content:approve_ca2_am"]'),
    ('client_viewer', 'Khách người xem', '["client_portal:read"]'),
    ('client_approver', 'Khách người duyệt', '["client_budget:approve","content:approve_ca3","kb_source:approve"]')
ON CONFLICT (role_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS tenant_role_assignments (
    id         UUID PRIMARY KEY,
    tenant_id  UUID NOT NULL REFERENCES tenants (id),
    user_ref   TEXT NOT NULL,
    role_code  TEXT NOT NULL REFERENCES tenant_role_templates (role_code),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, user_ref, role_code)
);

CREATE INDEX IF NOT EXISTS idx_tenant_role_assignments_tenant
    ON tenant_role_assignments (tenant_id);

ALTER TABLE tenant_role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_role_assignments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptt_meta_tenant_tenant_role_assignments ON tenant_role_assignments;
CREATE POLICY ptt_meta_tenant_tenant_role_assignments ON tenant_role_assignments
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
VALUES ('b4-tenant-rbac', 'tenant role templates and assignments')
ON CONFLICT (version) DO NOTHING;
