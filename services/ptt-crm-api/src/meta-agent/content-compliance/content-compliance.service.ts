import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CALENDAR_MANAGE_CAP,
  CALENDAR_VIEW_CAP,
  CONTENT_COMPLIANCE_DISABLED,
  UUID_RE,
  contentComplianceEnabled,
} from './content-compliance.rules';

type Body = Record<string, unknown>;

/** E4. Nest forwards signed calls to Python. It does not query content tables and does not run the checker. */
@Injectable()
export class ContentComplianceService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, write: boolean): Promise<MetaPrincipal> {
    if (!contentComplianceEnabled()) throw new NotFoundException({ error: CONTENT_COMPLIANCE_DISABLED });
    const principal = await this.principals.resolve(staff);
    const allowed = write
      ? principal.caps.has(CALENDAR_MANAGE_CAP)
      : principal.caps.has(CALENDAR_MANAGE_CAP) || principal.caps.has(CALENDAR_VIEW_CAP);
    if (!allowed) throw new ForbiddenException({ error: 'missing_cap' });
    return principal;
  }

  private clientOf(principal: MetaPrincipal, value: unknown): string {
    const clientId = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!UUID_RE.test(clientId)) throw new NotFoundException({ error: 'invalid_id' });
    if (!principal.tenantWide && !principal.clientIds.map((c) => c.toLowerCase()).includes(clientId)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return clientId;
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_compliance_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async check(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-compliance/items/${itemId}/check`, {}, { client_id: clientId });
  }

  async latest(staff: StaffJwtPayload | undefined, itemId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-compliance/items/${itemId}`, { client_id: clientId }, null);
  }

  async history(staff: StaffJwtPayload | undefined, itemId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-compliance/items/${itemId}/history`, { client_id: clientId }, null);
  }
}
