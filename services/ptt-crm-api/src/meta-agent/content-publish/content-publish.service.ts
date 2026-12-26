import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CONTENT_PUBLISH_DISABLED,
  UUID_RE,
  canManagePublish,
  canViewPublish,
  contentPublishEnabled,
} from './content-publish.rules';

type Body = Record<string, unknown>;

/** E8. Nest checks the session and forwards a signed call. Python owns the queue and tokens. */
@Injectable()
export class ContentPublishService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap: 'read' | 'manage'): Promise<MetaPrincipal> {
    if (!contentPublishEnabled()) throw new NotFoundException({ error: CONTENT_PUBLISH_DISABLED });
    const principal = await this.principals.resolve(staff);
    const allowed = cap === 'read' ? canViewPublish(principal.caps) : canManagePublish(principal.caps);
    if (!allowed) throw new ForbiddenException({ error: 'missing_cap' });
    return principal;
  }

  private uuidOf(value: string): string {
    const id = value.trim().toLowerCase();
    if (!UUID_RE.test(id)) throw new NotFoundException({ error: 'invalid_id' });
    return id;
  }

  private clientOf(principal: MetaPrincipal, value: unknown): string {
    const clientId = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!UUID_RE.test(clientId)) throw new NotFoundException({ error: 'invalid_id' });
    if (!principal.tenantWide && !principal.clientIds.map((c) => c.toLowerCase()).includes(clientId)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return clientId;
  }

  private stripSecrets(body: Body): Body {
    const next = { ...body };
    delete next.tenant_id;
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_publish_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async list(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, 'read');
    const forwarded: Record<string, unknown> = {};
    if (typeof query.client_id === 'string' && query.client_id) forwarded.client_id = this.clientOf(principal, query.client_id);
    if (typeof query.state === 'string' && query.state) forwarded.state = query.state;
    if (typeof query.from === 'string' && query.from) forwarded.from = query.from;
    if (typeof query.to === 'string' && query.to) forwarded.to = query.to;
    if (typeof query.target_id === 'string' && query.target_id) forwarded.target_id = this.uuidOf(query.target_id);
    return this.forward(principal, 'GET', '/content-publish/jobs', forwarded, null);
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff, 'read');
    return this.forward(principal, 'GET', '/content-publish/me', {}, null);
  }

  async detail(staff: StaffJwtPayload | undefined, id: string, query: Body) {
    const principal = await this.gate(staff, 'read');
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-publish/jobs/${this.uuidOf(id)}`, { client_id: clientId }, null);
  }

  async enqueue(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, 'manage');
    const clientId = this.clientOf(principal, body.client_id);
    const forwarded = this.stripSecrets(body);
    return this.forward(principal, 'POST', '/content-publish/jobs', {}, { ...forwarded, client_id: clientId });
  }

  async cancel(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-publish/jobs/${this.uuidOf(id)}/cancel`, {}, this.stripSecrets(body ?? {}));
  }

  async reschedule(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-publish/jobs/${this.uuidOf(id)}/reschedule`, {}, this.stripSecrets(body ?? {}));
  }

  async retry(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-publish/jobs/${this.uuidOf(id)}/retry`, {}, {});
  }

  async confirmDisclosure(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-publish/jobs/${this.uuidOf(id)}/confirm-disclosure`, {}, {});
  }
}
