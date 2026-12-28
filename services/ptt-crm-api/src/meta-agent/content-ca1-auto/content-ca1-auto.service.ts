import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CA1_MANAGE_CAP,
  CA1_TAKEDOWN_CAP,
  CONTENT_CA1_AUTO_DISABLED,
  UUID_RE,
  canViewCa1Auto,
  contentCa1AutoEnabled,
} from './content-ca1-auto.rules';

type Body = Record<string, unknown>;

/** E11. Nest checks the session and forwards a signed call. Python owns CA1 auto-approval. */
@Injectable()
export class ContentCa1AutoService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap?: string): Promise<MetaPrincipal> {
    if (!contentCa1AutoEnabled()) throw new NotFoundException({ error: CONTENT_CA1_AUTO_DISABLED });
    const principal = await this.principals.resolve(staff);
    if (cap) {
      if (!principal.caps.has(cap)) throw new ForbiddenException({ error: 'missing_cap' });
    } else if (!canViewCa1Auto(principal.caps)) {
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_ca1_auto_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-ca1-auto/me', {}, null);
  }

  async log(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-ca1-auto/log', this.queryOf(principal, query), null);
  }

  async trust(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-ca1-auto/trust-scores', this.queryOf(principal, query), null);
  }

  async jobs(staff: StaffJwtPayload | undefined, query: Record<string, unknown>) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-ca1-auto/jobs', this.queryOf(principal, query), null);
  }

  async reenable(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, CA1_MANAGE_CAP);
    return this.forward(
      principal, 'POST', `/content-ca1-auto/trust-scores/${this.uuidOf(id)}/reenable`, {}, this.stripSecrets(body),
    );
  }

  async takedown(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, CA1_TAKEDOWN_CAP);
    return this.forward(
      principal, 'POST', `/content-ca1-auto/jobs/${this.uuidOf(id)}/quick-takedown`, {}, this.stripSecrets(body),
    );
  }

  async cancel(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, CA1_MANAGE_CAP);
    return this.forward(
      principal, 'POST', `/content-ca1-auto/jobs/${this.uuidOf(id)}/cancel`, {}, this.stripSecrets(body),
    );
  }
}
