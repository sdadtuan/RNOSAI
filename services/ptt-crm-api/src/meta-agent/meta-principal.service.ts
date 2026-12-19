import { ForbiddenException, Injectable, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { TENANT_ROLE_TEMPLATES } from '../meta-intelligence/meta-rbac.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Roles that see every client of their own tenant. Everyone else needs an assignment row. */
export const TENANT_WIDE_ROLES: ReadonlySet<string> = new Set(['admin_tenant']);

/**
 * Who is calling, resolved on the server for ONE request.
 * Nothing in here comes from a header or a body the browser controls.
 */
export interface MetaPrincipal {
  userId: string;
  tenantId: string;
  roles: readonly string[];
  caps: ReadonlySet<string>;
  tenantWide: boolean;
  /** Clients this staff user looks after inside the tenant. Empty for tenant-wide roles (not used). */
  clientIds: readonly string[];
}

/**
 * Resolves the tenant, caps and client scope of an authenticated staff user.
 *
 * - tenant: the tenant_role_assignments rows of the user (user_ref = JWT sub). Zero tenants or more
 *   than one tenant is a denial. The browser cannot pick a tenant.
 * - caps: the role templates in code (TENANT_ROLE_TEMPLATES). Changing who may see recommendations
 *   is a change to that one constant.
 * - clients: staff_user_clients joined to clients.tenant_id = the tenant of the session, the same
 *   rule as ptt_meta/client_scope.staff_assigned on the Python side.
 *
 * These lookups are filtered by the authenticated user id, so they run without the RLS GUCs
 * (the tenant is not known yet when the first one runs).
 */
@Injectable()
export class MetaPrincipalService implements OnModuleDestroy {
  private pool: Pool | null = null;
  private staffTenantColumn: Promise<boolean> | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private hasStaffTenantColumn(): Promise<boolean> {
    if (!this.staffTenantColumn) {
      this.staffTenantColumn = this.db
        .query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'staff_users' AND column_name = 'tenant_id'`,
        )
        .then((result) => (result.rowCount ?? 0) > 0)
        .catch((error) => {
          this.staffTenantColumn = null;
          throw error;
        });
    }
    return this.staffTenantColumn;
  }

  /** True when `userRef` is a staff user that may hold a role in `tenantId` (own tenant when staff_users has one). */
  async staffUserInTenant(userRef: string, tenantId: string): Promise<boolean> {
    if (!UUID.test(userRef) || !UUID.test(tenantId)) return false;
    const staffTenant = await this.hasStaffTenantColumn();
    const result = staffTenant
      ? await this.db.query(`SELECT 1 FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid`, [userRef, tenantId])
      : await this.db.query(`SELECT 1 FROM staff_users WHERE id = $1::uuid`, [userRef]);
    return (result.rowCount ?? 0) > 0;
  }

  async resolve(staff: StaffJwtPayload | undefined): Promise<MetaPrincipal> {
    if (!staff || staff.token_type !== 'access' || staff.scope) {
      throw new UnauthorizedException({ error: 'Unauthorized' });
    }
    const userId = String(staff.sub ?? '').trim();
    if (!userId) throw new UnauthorizedException({ error: 'Unauthorized' });

    const assigned = await this.db.query(
      `SELECT DISTINCT tenant_id::text AS tenant_id, role_code
       FROM tenant_role_assignments
       WHERE user_ref = $1`,
      [userId],
    );
    const rows = assigned.rows as Array<{ tenant_id: string; role_code: string }>;
    const tenants = new Set(rows.map((row) => row.tenant_id));
    if (tenants.size === 0) throw new ForbiddenException({ error: 'tenant_scope_denied' });
    if (tenants.size > 1) throw new ForbiddenException({ error: 'tenant_ambiguous' });
    const tenantId = [...tenants][0];
    const roles = rows.map((row) => row.role_code).filter((role) => Boolean(TENANT_ROLE_TEMPLATES[role]));

    if (!UUID.test(userId)) throw new ForbiddenException({ error: 'tenant_scope_denied' });
    const staffTenant = await this.hasStaffTenantColumn();
    if (staffTenant) {
      const own = await this.db.query(`SELECT 1 FROM staff_users WHERE id = $1::uuid AND tenant_id = $2::uuid`, [
        userId,
        tenantId,
      ]);
      if ((own.rowCount ?? 0) < 1) throw new ForbiddenException({ error: 'tenant_scope_denied' });
    }

    const caps = new Set<string>();
    for (const role of roles) for (const cap of TENANT_ROLE_TEMPLATES[role]) caps.add(cap);
    const tenantWide = roles.some((role) => TENANT_WIDE_ROLES.has(role));

    let clientIds: string[] = [];
    if (!tenantWide) {
      const scope = await this.db.query(
        `SELECT DISTINCT suc.client_id::text AS client_id
         FROM staff_user_clients suc
         JOIN clients c ON c.id = suc.client_id
         ${staffTenant ? 'JOIN staff_users su ON su.id = suc.user_id AND su.tenant_id = $2::uuid' : ''}
         WHERE suc.user_id = $1::uuid AND c.tenant_id = $2::uuid
         ORDER BY 1`,
        [userId, tenantId],
      );
      clientIds = (scope.rows as Array<{ client_id: string }>).map((row) => row.client_id);
    }
    return { userId, tenantId, roles, caps, tenantWide, clientIds };
  }
}
