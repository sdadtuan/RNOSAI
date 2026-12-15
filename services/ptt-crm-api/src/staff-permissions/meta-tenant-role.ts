/**
 * Tenant role decision used by the Meta RBAC API.
 * The session tenant is the only tenant id. Callers do not pass a tenant parameter.
 */
export { TENANT_ROLE_TEMPLATES, decideTenantRole } from '../meta-intelligence/meta-rbac.util';
