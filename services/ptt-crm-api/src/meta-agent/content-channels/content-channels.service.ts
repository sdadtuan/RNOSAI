import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CONTENT_CHANNEL_DISABLED,
  UUID_RE,
  canManageChannels,
  canViewChannels,
  contentChannelConnectEnabled,
} from './content-channels.rules';

type Body = Record<string, unknown>;

/** E7. Nest checks the session and forwards a signed call. Python encrypts and rechecks rights. */
@Injectable()
export class ContentChannelsService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap: 'read' | 'manage'): Promise<MetaPrincipal> {
    if (!contentChannelConnectEnabled()) throw new NotFoundException({ error: CONTENT_CHANNEL_DISABLED });
    const principal = await this.principals.resolve(staff);
    const allowed = cap === 'read' ? canViewChannels(principal.caps) : canManageChannels(principal.caps);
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_channel_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async list(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, 'read');
    const forwarded: Record<string, unknown> = {};
    if (typeof query.client_id === 'string' && query.client_id) forwarded.client_id = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', '/content-channels', forwarded, null);
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff, 'read');
    return this.forward(principal, 'GET', '/content-channels/me', {}, null);
  }

  async detail(staff: StaffJwtPayload | undefined, id: string, query: Body) {
    const principal = await this.gate(staff, 'read');
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-channels/targets/${this.uuidOf(id)}`, { client_id: clientId }, null);
  }

  async register(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, 'manage');
    const clientId = this.clientOf(principal, body.client_id);
    const forwarded = this.stripSecrets(body);
    return this.forward(principal, 'POST', '/content-channels/connections', {}, { ...forwarded, client_id: clientId });
  }

  async disconnectConnection(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-channels/connections/${this.uuidOf(id)}/disconnect`, {}, {});
  }

  async connectTarget(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, 'manage');
    const clientId = this.clientOf(principal, body.client_id);
    const forwarded = this.stripSecrets(body);
    return this.forward(principal, 'POST', '/content-channels/targets', {}, { ...forwarded, client_id: clientId });
  }

  async refresh(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-channels/targets/${this.uuidOf(id)}/refresh`, {}, {});
  }

  async disconnectTarget(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, 'manage');
    return this.forward(principal, 'POST', `/content-channels/targets/${this.uuidOf(id)}/disconnect`, {}, {});
  }
}
