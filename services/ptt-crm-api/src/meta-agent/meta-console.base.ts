import { ForbiddenException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaPrincipal, MetaPrincipalService } from './meta-principal.service';
import { runtimeFlagOn } from '../feature-flags/feature-flag-overlay';

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/** C20 API flags. One per page; the LLM tab has its own flag inside the settings page. */
export const C20_FLAGS = {
  settings: 'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED',
  llm: 'PTT_META_AGENT_LLM_ENABLED',
  preflight: 'PTT_META_AGENT_PREFLIGHT_ENABLED',
  audit: 'PTT_META_AGENT_AUDIT_FULL_ENABLED',
} as const;

/**
 * Caps for the C20 routes, in ONE place. Names are PROPOSED (Q-N10) and come from TENANT_ROLE_TEMPLATES
 * (meta-intelligence/meta-rbac.util.ts), never from a header. Changing who may open a page means
 * changing that constant, not this file.
 */
export const C20_CAPS = {
  settingsView: 'meta_agent_settings:view',
  autonomyManage: 'meta_agent_autonomy:manage',
  autonomyLower: 'meta_agent_autonomy:lower',
  pinWrite: 'meta_agent_pin:write',
  playbookEdit: 'meta_agent:configure',
  rolesView: 'tenant_users:manage',
  llmView: 'meta_agent:configure',
  preflightView: 'meta_agent_preflight:view',
  auditView: 'meta_agent_audit:view',
  auditExport: 'meta_agent_audit:export',
} as const;

export function c20FlagEnabled(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeFlagOn(name, env, TRUTHY.has((env[name] ?? '').trim().toLowerCase()));
}

export function anyC20PageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return [C20_FLAGS.settings, C20_FLAGS.preflight, C20_FLAGS.audit].some((flag) => c20FlagEnabled(flag, env));
}

export type Gate = { principal: MetaPrincipal } | { error: string };

/**
 * What every C20 service needs: one pool, the page flag, who is calling (from the authenticated
 * session), a cap check, and the client scope rules. Nothing here reads a header or a body.
 */
@Injectable()
export class MetaConsoleBase implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
  ) {}

  get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  /** Flag first (a disabled page never touches the database), then the session, then the cap. */
  async authorize(staff: StaffJwtPayload | undefined, flag: string, disabledError: string, cap: string): Promise<Gate> {
    if (!c20FlagEnabled(flag)) return { error: disabledError };
    const principal = await this.principals.resolve(staff);
    if (!principal.caps.has(cap)) throw new ForbiddenException({ error: 'missing_cap' });
    return { principal };
  }

  /** `AND column = ANY($n)` for callers who see only assigned clients. Empty for tenant-wide roles. */
  scopeSql(principal: MetaPrincipal, column: string, values: unknown[]): string {
    if (principal.tenantWide) return '';
    values.push([...principal.clientIds]);
    return ` AND ${column} = ANY($${values.length}::uuid[])`;
  }

  /** A client outside the caller's scope is a 403, never a silently empty answer. */
  async assertClientInScope(principal: MetaPrincipal, clientId: string): Promise<void> {
    if (!UUID_RE.test(clientId)) throw new ForbiddenException({ error: 'client_scope_denied' });
    if (!principal.tenantWide) {
      if (!principal.clientIds.map((id) => id.toLowerCase()).includes(clientId.toLowerCase())) {
        throw new ForbiddenException({ error: 'client_scope_denied' });
      }
      return;
    }
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT 1 FROM clients WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [clientId, principal.tenantId],
    );
    if ((result.rowCount ?? 0) < 1) throw new ForbiddenException({ error: 'client_scope_denied' });
  }

  /** The clients this caller may pick from, with names, inside the session tenant. */
  async visibleClients(principal: MetaPrincipal): Promise<Array<{ id: string; name: string }>> {
    if (!principal.tenantWide && principal.clientIds.length === 0) return [];
    const values: unknown[] = [principal.tenantId];
    const scope = this.scopeSql(principal, 'c.id', values);
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT c.id::text AS id, c.name FROM clients c WHERE c.tenant_id = $1::uuid${scope} ORDER BY c.name, c.id`,
      values,
    );
    return (result.rows as Array<{ id: string; name: string | null }>).map((row) => ({
      id: row.id,
      name: String(row.name ?? '').trim() || `Khách ${row.id.slice(0, 8)}`,
    }));
  }
}
