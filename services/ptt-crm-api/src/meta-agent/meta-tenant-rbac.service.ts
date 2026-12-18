import { ForbiddenException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import { TENANT_ROLE_TEMPLATES, decideTenantRole } from '../staff-permissions/meta-tenant-role';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaPrincipalService } from './meta-principal.service';
import { randomUUID } from 'crypto';

const RBAC_FLAG = 'PTT_META_AGENT_TENANT_RBAC_ENABLED';
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
/** Assigning roles, or reading another user's caps, is user management inside the tenant. */
export const TENANT_RBAC_MANAGE_CAP = 'tenant_users:manage';

@Injectable()
export class MetaTenantRbacService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
  ) {}

  private get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl });
    }
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private enabled(): boolean {
    return TRUTHY.has((process.env[RBAC_FLAG] ?? '').trim().toLowerCase());
  }

  async assign(staff: StaffJwtPayload | undefined, userRef: string, roleCode: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.enabled()) return { ok: false, error: 'tenant_rbac_disabled' };
    const principal = await this.principals.resolve(staff);
    if (!principal.caps.has(TENANT_RBAC_MANAGE_CAP)) throw new ForbiddenException({ error: 'missing_cap' });
    if (!TENANT_ROLE_TEMPLATES[roleCode]) return { ok: false, error: 'role_unknown' };
    if (!(await this.principals.staffUserInTenant(userRef, principal.tenantId))) {
      throw new ForbiddenException({ error: 'user_scope_denied' });
    }
    await runWithMetaTenant(principal.tenantId, () =>
      queryWithMetaTenant(
        this.db,
        `INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code)
         VALUES ($1::uuid, $2::uuid, $3, $4)
         ON CONFLICT (tenant_id, user_ref, role_code) DO NOTHING`,
        [randomUUID(), principal.tenantId, userRef, roleCode],
      ),
    );
    return { ok: true };
  }

  async check(
    staff: StaffJwtPayload | undefined,
    userRef: string,
    cap: string,
  ): Promise<{ ok: boolean; allowed: boolean; error: string | null }> {
    if (!this.enabled()) return { ok: false, allowed: false, error: 'tenant_rbac_disabled' };
    const principal = await this.principals.resolve(staff);
    const target = userRef || principal.userId;
    if (target !== principal.userId && !principal.caps.has(TENANT_RBAC_MANAGE_CAP)) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const result = await runWithMetaTenant(principal.tenantId, () =>
      queryWithMetaTenant(
        this.db,
        `SELECT t.caps
         FROM tenant_role_assignments a
         JOIN tenant_role_templates t ON t.role_code = a.role_code
         WHERE a.user_ref = $1 AND a.tenant_id = $2::uuid`,
        [target, principal.tenantId],
      ),
    );
    const caps = result.rows.flatMap((row) => {
      const raw = (row as { caps?: unknown }).caps;
      return Array.isArray(raw) ? raw.map(String) : [];
    });
    const decision = decideTenantRole({
      enabled: true,
      sessionTenant: principal.tenantId,
      resourceTenant: principal.tenantId,
      caps,
      cap,
    });
    return { ok: true, ...decision };
  }
}
