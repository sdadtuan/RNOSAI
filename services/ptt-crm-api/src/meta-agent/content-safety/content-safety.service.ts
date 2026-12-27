import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  BREAKER_RESET_CAP,
  CONTENT_SAFETY_DISABLED,
  KILL_ACTIVATE_CAP,
  KILL_DEACTIVATE_CAP,
  POST_EXECUTE_CAP,
  POST_REQUEST_CAP,
  TAKEDOWN_CAP,
  UUID_RE,
  canViewSafety,
  contentSafetyEnabled,
} from './content-safety.rules';

type Body = Record<string, unknown>;

/** E9. Nest checks the session and forwards a signed call. Python owns kill, breaker and R3. */
@Injectable()
export class ContentSafetyService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap?: string): Promise<MetaPrincipal> {
    if (!contentSafetyEnabled()) throw new NotFoundException({ error: CONTENT_SAFETY_DISABLED });
    const principal = await this.principals.resolve(staff);
    if (cap) {
      if (!principal.caps.has(cap)) throw new ForbiddenException({ error: 'missing_cap' });
    } else if (!canViewSafety(principal.caps)) {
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_safety_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-safety/me', {}, null);
  }

  async listKills(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-safety/kill-switches', {}, null);
  }

  async activate(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, KILL_ACTIVATE_CAP);
    const forwarded = this.stripSecrets(body);
    if (forwarded.client_id) forwarded.client_id = this.clientOf(principal, forwarded.client_id);
    if (typeof forwarded.target_id === 'string' && forwarded.target_id) forwarded.target_id = this.uuidOf(forwarded.target_id);
    return this.forward(principal, 'POST', '/content-safety/kill-switches/activate', {}, forwarded);
  }

  async deactivate(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, KILL_DEACTIVATE_CAP);
    const forwarded = this.stripSecrets(body);
    if (forwarded.client_id) forwarded.client_id = this.clientOf(principal, forwarded.client_id);
    if (typeof forwarded.target_id === 'string' && forwarded.target_id) forwarded.target_id = this.uuidOf(forwarded.target_id);
    return this.forward(principal, 'POST', '/content-safety/kill-switches/deactivate', {}, forwarded);
  }

  async report(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-safety/kill-switches/report', {}, null);
  }

  async breakers(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-safety/breakers', {}, null);
  }

  async resetBreaker(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, BREAKER_RESET_CAP);
    const forwarded = this.stripSecrets(body);
    if (typeof forwarded.target_id === 'string' && forwarded.target_id) forwarded.target_id = this.uuidOf(forwarded.target_id);
    return this.forward(principal, 'POST', '/content-safety/breakers/reset', {}, forwarded);
  }

  async listRequests(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'GET', '/content-safety/post-requests', {}, null);
  }

  async createRequest(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, POST_REQUEST_CAP);
    const forwarded = this.stripSecrets(body);
    if (typeof forwarded.job_id === 'string' && forwarded.job_id) forwarded.job_id = this.uuidOf(forwarded.job_id);
    return this.forward(principal, 'POST', '/content-safety/post-requests', {}, forwarded);
  }

  async decide(staff: StaffJwtPayload | undefined, id: string, action: 'approve' | 'reject', body: Body) {
    const principal = await this.gate(staff, TAKEDOWN_CAP);
    return this.forward(principal, 'POST', `/content-safety/post-requests/${this.uuidOf(id)}/${action}`, {}, this.stripSecrets(body));
  }

  async execute(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff, POST_EXECUTE_CAP);
    return this.forward(principal, 'POST', `/content-safety/post-requests/${this.uuidOf(id)}/execute`, {}, {});
  }

  async cancel(staff: StaffJwtPayload | undefined, id: string) {
    const principal = await this.gate(staff);
    return this.forward(principal, 'POST', `/content-safety/post-requests/${this.uuidOf(id)}/cancel`, {}, {});
  }
}
