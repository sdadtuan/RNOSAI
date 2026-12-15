-- B4 down: drop assignments, then templates. Does not drop tenants.

DROP TABLE IF EXISTS tenant_role_assignments;
DROP TABLE IF EXISTS tenant_role_templates;
DELETE FROM schema_migrations WHERE version = 'b4-tenant-rbac';
