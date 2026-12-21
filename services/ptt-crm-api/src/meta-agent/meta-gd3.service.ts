import { ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { UUID_RE } from './meta-console.base';
import { GD3_DISABLED, findGd3Route, gd3FlagOn, type Gd3Route } from './meta-gd3-routes';
import { GD3_KEY_ENV, signGd3Request, TENANT_WIDE_SCOPE, type Gd3Identity } from './meta-gd3-signature';
import { studioSigningKey } from './meta-studio-signature';
import { MetaPrincipalService } from './meta-principal.service';

export const DEFAULT_GD3_INTERNAL_URL = 'http://127.0.0.1:5056';
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

export interface Gd3Reply {
  status: number;
  body: unknown;
  requestId: string;
}

/** The caller's X-Request-Id when it is well formed, otherwise a new one. Never trusted for anything else. */
export function requestIdFrom(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return REQUEST_ID_RE.test(text) ? text : randomUUID();
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * GĐ3 D13 API on the main Nest app. Per request, in this order:
 * 1. the route flags (off: 404 *_disabled, nothing read, nothing forwarded);
 * 2. the session (StaffOnlyGuard / PortalJwtGuard ran already) resolved to tenant, roles and client scope on the
 *    server (MetaPrincipalService); the browser never names a tenant, an actor or a role;
 * 3. the role group of the route and unknown body / query fields (400);
 * 4. forward to ptt_meta/cr_api.py with the identity and the request id signed (PTT_META_GD3_API_SIGNING_KEY).
 */
@Injectable()
export class MetaGd3Service implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly principals: MetaPrincipalService,
    private readonly config: AppConfigService,
  ) {}

  get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private gate(method: 'GET' | 'POST', path: string, kind: 'staff' | 'client', requestId: string): Gd3Route | Gd3Reply {
    const route = findGd3Route(method, path);
    if (!route || (route.kind ?? 'staff') !== kind) throw new NotFoundException({ error: 'not_found' });
    for (const flag of route.flags) {
      if (!gd3FlagOn(flag)) return { status: 404, body: { error: GD3_DISABLED[flag] }, requestId };
    }
    return route;
  }

  private static fields(route: Gd3Route, query: Record<string, unknown>, body: unknown, method: string): string[] | 'body_invalid' {
    const unknownQuery = Object.keys(query).filter((key) => !(route.query ?? []).includes(key));
    if (method !== 'POST') return unknownQuery;
    if (body !== undefined && !plainObject(body)) return 'body_invalid';
    const unknownBody = Object.keys((body as Record<string, unknown>) ?? {}).filter((key) => !(route.body ?? []).includes(key));
    return [...unknownQuery, ...unknownBody].sort();
  }

  async staff(
    staff: StaffJwtPayload | undefined,
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, unknown>,
    body: unknown,
    requestId: string,
  ): Promise<Gd3Reply> {
    const gated = this.gate(method, path, 'staff', requestId);
    if ('status' in gated) return gated;
    const principal = await this.principals.resolve(staff);
    if (!gated.roles.some((role) => principal.roles.includes(role))) {
      throw new ForbiddenException({ error: 'role_forbidden' });
    }
    const bad = MetaGd3Service.fields(gated, query, body, method);
    if (bad === 'body_invalid') return { status: 400, body: { error: 'body_invalid' }, requestId };
    if (bad.length) return { status: 400, body: { error: 'unknown_fields', fields: bad }, requestId };
    const wanted = [query.client_id, plainObject(body) ? body.client_id : undefined].filter((v) => typeof v === 'string') as string[];
    if (!principal.tenantWide && wanted.some((id) => !principal.clientIds.map((c) => c.toLowerCase()).includes(id.toLowerCase()))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return this.forward(method, path, query, body, {
      tenant: principal.tenantId,
      client: '',
      clientScope: principal.tenantWide ? TENANT_WIDE_SCOPE : [...principal.clientIds].sort(),
      actor: principal.userId,
      kind: 'staff',
      requestId,
    });
  }

  async portal(user: PortalJwtPayload, path: string, query: Record<string, unknown>, requestId: string): Promise<Gd3Reply> {
    const gated = this.gate('GET', path, 'client', requestId);
    if ('status' in gated) return gated;
    const clientId = String(user?.client_id ?? '').trim();
    if (!UUID_RE.test(clientId)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const bad = MetaGd3Service.fields(gated, query, undefined, 'GET');
    if (bad.length) return { status: 400, body: { error: 'unknown_fields', fields: bad }, requestId };
    const owner = await this.db.query(`SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid`, [clientId]);
    const tenantId = (owner.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '';
    if (!tenantId) throw new ForbiddenException({ error: 'client_scope_denied' });
    if (!(await this.portalEnabled(tenantId))) return { status: 200, body: { ok: false, error: 'portal_summary_not_enabled' }, requestId };
    return this.forward('GET', path, query, undefined, {
      tenant: tenantId,
      client: clientId.toLowerCase(),
      clientScope: [clientId.toLowerCase()],
      actor: `portal:${String(user.sub ?? '')}`,
      kind: 'client',
      requestId,
    });
  }

  /** Same switch as the C21 portal summary: no row, FALSE or the table not migrated all mean "not enabled". */
  private async portalEnabled(tenantId: string): Promise<boolean> {
    try {
      return await runWithMetaTenant(tenantId, async () => {
        const out = await queryWithMetaTenant(
          this.db,
          `SELECT portal_summary_enabled FROM meta_tenant_portal_settings WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
        return (out.rows[0] as { portal_summary_enabled?: unknown } | undefined)?.portal_summary_enabled === true;
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '42P01' || code === '42703') return false;
      throw err;
    }
  }

  private async forward(method: 'GET' | 'POST', path: string, query: Record<string, unknown>, body: unknown, who: Gd3Identity): Promise<Gd3Reply> {
    const requestId = who.requestId;
    const key = studioSigningKey(process.env[GD3_KEY_ENV]);
    if (!key) return { status: 503, body: { error: 'gd3_api_key_unset' }, requestId };
    const base = (process.env.PTT_META_GD3_API_INTERNAL_URL ?? DEFAULT_GD3_INTERNAL_URL).trim().replace(/\/$/, '');
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (typeof value === 'string') params.append(name, value);
    const qs = params.toString();
    const fullPath = `/api/v1/meta-gd3${path}${qs ? `?${qs}` : ''}`;
    const payload = method === 'POST' ? JSON.stringify(body ?? {}) : '';
    const headers: Record<string, string> = { ...signGd3Request(key, method, fullPath, payload, who) };
    if (method === 'POST') headers['content-type'] = 'application/json';
    try {
      const res = await fetch(`${base}${fullPath}`, {
        method,
        headers,
        body: method === 'POST' ? payload : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: 'gd3_bad_response' };
      }
      if (res.status === 401) return { status: 502, body: { error: 'gd3_rejected' }, requestId };
      return { status: res.status, body: parsed, requestId };
    } catch {
      return { status: 502, body: { error: 'gd3_unavailable' }, requestId };
    }
  }
}
