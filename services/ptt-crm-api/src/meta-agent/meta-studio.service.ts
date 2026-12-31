import { ForbiddenException, Injectable, NotFoundException, OnModuleDestroy, Optional } from '@nestjs/common';
import { FeatureFlagsRuntimeService } from '../feature-flags/feature-flags.runtime';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { c20FlagEnabled, UUID_RE } from './meta-console.base';
import { MetaPrincipalService } from './meta-principal.service';
import { signStudioRequest, studioSigningKey, TENANT_WIDE_SCOPE, type StudioIdentity } from './meta-studio-signature';

export const META_STUDIO_FLAG = 'PTT_META_AGENT_STUDIO_ROUTES_ENABLED';
export const DEFAULT_STUDIO_INTERNAL_URL = 'http://127.0.0.1:5055';

/** GĐ1 staff screens (B5–B16). portal-kb is reached only through the portal route. */
export const STAFF_STUDIO_SCREENS: ReadonlySet<string> = new Set([
  'kpi',
  'notify',
  'digest',
  'audit',
  'health',
  'season',
  'handoff',
  'signal',
  'baseline',
  'brand',
  'kb',
  'sac',
]);

/** Same cap the ops menu uses to show the Meta Ads Agent group (canViewMetaAgent). */
export const STUDIO_VIEW_CAP = 'crm_facebook_ads:view';

export interface StudioReply {
  status: number;
  body: unknown;
}

export function metaStudioEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return c20FlagEnabled(META_STUDIO_FLAG, env);
}

/**
 * GĐ1 studio routes on the main Nest app. Who is calling is decided here, never by the browser:
 * - staff: tenant, actor and client scope from MetaPrincipalService; section caps from
 *   StaffAuthService.me() (the same caps /staff/auth/me gives the ops UI). X-Tenant-Id, X-Client-Id,
 *   X-Actor, X-Caps and X-Kind are not read.
 * - portal: client from the portal JWT, tenant from the clients table.
 * The identity goes to the studio Flask in headers signed with PTT_META_STUDIO_SIGNING_KEY.
 */
@Injectable()
export class MetaStudioService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly principals: MetaPrincipalService,
    private readonly staffAuth: StaffAuthService,
    private readonly config: AppConfigService,
    @Optional() private readonly runtime?: FeatureFlagsRuntimeService,
  ) {}

  get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async forStaff(staff: StaffJwtPayload | undefined, method: 'GET' | 'POST', screen: string, itemId: string | null, body: unknown): Promise<StudioReply> {
    if (!metaStudioEnabled()) throw new NotFoundException({ error: 'meta_studio_disabled' });
    if (!STAFF_STUDIO_SCREENS.has(screen)) throw new NotFoundException({ error: 'unknown_screen' });
    const principal = await this.principals.resolve(staff);
    const me = await this.staffAuth.me(staff as StaffJwtPayload);
    const caps = (me.caps ?? []).map((cap) => `${cap.section}:${cap.action}`);
    if (!caps.includes(STUDIO_VIEW_CAP)) throw new ForbiddenException({ error: 'meta_studio_forbidden' });
    const fields = (body as { fields?: Record<string, unknown> } | undefined)?.fields;
    const wanted = fields && typeof fields === 'object' ? String(fields.client_id ?? '').trim() : '';
    if (wanted && !principal.tenantWide && !principal.clientIds.includes(wanted)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return this.forward(method, screen, itemId, body, {
      tenant: principal.tenantId,
      client: '',
      clientScope: principal.tenantWide ? TENANT_WIDE_SCOPE : [...principal.clientIds].sort(),
      actor: principal.userId,
      caps,
      kind: 'staff',
    });
  }

  async forPortal(user: PortalJwtPayload, method: 'GET' | 'POST', itemId: string | null, body: unknown): Promise<StudioReply> {
    const clientId = String(user?.client_id ?? '').trim();
    if (!UUID_RE.test(clientId)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const owner = await this.db.query(`SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid`, [clientId]);
    const tenantId = (owner.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '';
    if (!tenantId) throw new ForbiddenException({ error: 'client_scope_denied' });
    if (this.runtime) {
      await this.runtime.primeTenant(tenantId);
      const on = this.runtime.runWithTenant(tenantId, () => metaStudioEnabled());
      if (!on) throw new NotFoundException({ error: 'meta_studio_disabled' });
    } else if (!metaStudioEnabled()) {
      throw new NotFoundException({ error: 'meta_studio_disabled' });
    }
    return this.forward(method, 'portal-kb', itemId, body, {
      tenant: tenantId,
      client: clientId,
      clientScope: [clientId],
      actor: String(user.sub ?? ''),
      caps: user.role === 'approver' ? ['kb_source:approve', 'meta_agent:approve'] : [],
      kind: 'client',
    });
  }

  private async forward(method: 'GET' | 'POST', screen: string, itemId: string | null, body: unknown, who: StudioIdentity): Promise<StudioReply> {
    const key = studioSigningKey(process.env.PTT_META_STUDIO_SIGNING_KEY);
    if (!key) return { status: 503, body: { error: 'studio_key_unset' } };
    const base = (process.env.PTT_META_STUDIO_INTERNAL_URL ?? DEFAULT_STUDIO_INTERNAL_URL).trim().replace(/\/$/, '');
    const path = `/api/v1/meta-studio/${encodeURIComponent(screen)}${itemId ? `/${encodeURIComponent(itemId)}` : ''}`;
    const payload = method === 'POST' ? JSON.stringify(body ?? {}) : '';
    const headers: Record<string, string> = { ...signStudioRequest(key, method, path, payload, who) };
    if (method === 'POST') headers['content-type'] = 'application/json';
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: method === 'POST' ? payload : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: 'studio_bad_response' };
      }
      if (res.status === 401) return { status: 502, body: { error: 'studio_rejected' } };
      return { status: res.status, body: parsed };
    } catch {
      return { status: 502, body: { error: 'studio_unavailable' } };
    }
  }
}
