import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  BOOST_PROPOSE_CAP,
  CONTENT_INSIGHTS_DISABLED,
  UUID_RE,
  canViewInsights,
  contentInsightsEnabled,
} from './content-insights.rules';

type Body = Record<string, unknown>;

/** E10. Nest checks the session and forwards a signed call. Python owns insights and boost proposals. */
@Injectable()
export class ContentInsightsService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap?: string): Promise<MetaPrincipal> {
    if (!contentInsightsEnabled()) throw new NotFoundException({ error: CONTENT_INSIGHTS_DISABLED });
    const principal = await this.principals.resolve(staff);
    if (cap) {
      if (!principal.caps.has(cap)) throw new ForbiddenException({ error: 'missing_cap' });
    } else if (!canViewInsights(principal.caps)) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    return principal;
  }

  private uuidOf(value: string): string {
    const id = value.trim().toLowerCase();
    if (!UUID_RE.test(id)) throw new NotFoundException({ error: 'invalid_id' });
    return id;
  }

  private stripSecrets(body: Body): Body {
    const next = { ...body };
    delete next.tenant_id;
    return next;
  }

  private clientOf(principal: MetaPrincipal, value: unknown): string | undefined {
    if (value == null || value === '') return undefined;
    const clientId = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!UUID_RE.test(clientId)) throw new NotFoundException({ error: 'invalid_id' });
    if (!principal.tenantWide && !principal.clientIds.map((c) => c.toLowerCase()).includes(clientId)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return clientId;
  }

  private queryOf(principal: MetaPrincipal, query: Record<string, unknown>): Record<string, unknown> {
    const next = { ...query };
    delete next.tenant_id;
    if (next.client_id) next.client_id = this.clientOf(principal, next.client_id);
    if (typeof next.target_id === 'string' && next.target_id) next.target_id = this.uuidOf(next.target_id);
    return next;
  }

  private async forward(
    principal: MetaPrincipal,
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, unknown>,
    body: unknown,
  ): Promise<unknown> {
    const reply = await forwardGd3(method, path, query, body, {
      tenant: principal.tenantId,
      client: '',
      clientScope: principal.tenantWide ? TENANT_WIDE_SCOPE : [...principal.clientIds],
      actor: principal.userId,
      kind: 'staff',
      requestId: randomUUID(),
    });
    if (reply.status >= 400) {
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_insights_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-insights/me', {}, null);
  }

  async posts(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-insights/posts', this.queryOf(principal, query), null);
  }

  async ranking(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-insights/ranking', this.queryOf(principal, query), null);
  }

  async proposals(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-insights/boost-proposals', this.queryOf(principal, query), null);
  }

  async confirm(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, BOOST_PROPOSE_CAP);
    return this.forward(
      principal, 'POST', `/content-insights/boost-proposals/${this.uuidOf(id)}/confirm`, {}, this.stripSecrets(body),
    );
  }

  async reject(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, BOOST_PROPOSE_CAP);
    return this.forward(
      principal, 'POST', `/content-insights/boost-proposals/${this.uuidOf(id)}/reject`, {}, this.stripSecrets(body),
    );
  }

  async cancel(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, BOOST_PROPOSE_CAP);
    return this.forward(
      principal, 'POST', `/content-insights/boost-proposals/${this.uuidOf(id)}/cancel`, {}, this.stripSecrets(body),
    );
  }

  async weekly(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-insights/report/weekly', this.queryOf(principal, query), null);
  }
}
