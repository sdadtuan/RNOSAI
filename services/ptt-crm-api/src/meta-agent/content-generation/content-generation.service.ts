import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CALENDAR_MANAGE_CAP,
  CALENDAR_VIEW_CAP,
  CONTENT_GENERATION_DISABLED,
  CONTENT_VERIFIER_DISABLED,
  UUID_RE,
  contentGenerationEnabled,
  contentVerifierEnabled,
} from './content-generation.rules';

type Body = Record<string, unknown>;

/** Only an explicit true confirms a second, paid generation. */
function confirmation(body: Body): { regenerate?: true } {
  return body.regenerate === true ? { regenerate: true } : {};
}

/**
 * Content Agent E3. Nest does not generate copy and does not run the verifier. It checks the flag, the cap and the
 * client scope, then forwards a signed call to ptt_meta/cr_api.py. No content table is queried here.
 */
@Injectable()
export class ContentGenerationService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, kind: 'generation' | 'verifier', write: boolean): Promise<MetaPrincipal> {
    if (kind === 'generation' && !contentGenerationEnabled()) throw new NotFoundException({ error: CONTENT_GENERATION_DISABLED });
    if (kind === 'verifier' && !contentVerifierEnabled()) throw new NotFoundException({ error: CONTENT_VERIFIER_DISABLED });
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_generation_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async createBrief(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, 'generation', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-generation/briefs', {}, { ...body, client_id: clientId });
  }

  async listItems(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, 'generation', false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', '/content-generation/items', { client_id: clientId }, null);
  }

  async getItem(staff: StaffJwtPayload | undefined, itemId: string, query: Body) {
    const principal = await this.gate(staff, 'generation', false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-generation/items/${itemId}`, { client_id: clientId }, null);
  }

  async generateCaption(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, 'generation', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-generation/items/${itemId}/caption`, {}, { client_id: clientId, ...confirmation(body) });
  }

  async generateReels(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, 'generation', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-generation/items/${itemId}/reels`, {}, { client_id: clientId, ...confirmation(body) });
  }

  async generateVariant(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, 'generation', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-generation/items/${itemId}/variants`, {}, {
      client_id: clientId,
      variant_variable: body.variant_variable,
      ...confirmation(body),
    });
  }

  async updateDraft(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, 'generation', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-generation/items/${itemId}/draft`, {}, { ...body, client_id: clientId });
  }

  async verify(staff: StaffJwtPayload | undefined, itemId: string, body: Body) {
    const principal = await this.gate(staff, 'verifier', true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-generation/items/${itemId}/verify`, {}, { client_id: clientId });
  }
}
