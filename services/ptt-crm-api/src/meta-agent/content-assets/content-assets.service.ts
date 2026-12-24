import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  ASSET_GENERATION_DISABLED,
  CALENDAR_MANAGE_CAP,
  CALENDAR_VIEW_CAP,
  UUID_RE,
  assetGenerationEnabled,
} from './content-assets.rules';

type Body = Record<string, unknown>;

/** E5. Nest forwards signed calls. It does not query content tables. */
@Injectable()
export class ContentAssetsService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, write: boolean): Promise<MetaPrincipal> {
    if (!assetGenerationEnabled()) throw new NotFoundException({ error: ASSET_GENERATION_DISABLED });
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

  private async forward(principal: MetaPrincipal, method: 'GET' | 'POST', path: string, query: Record<string, unknown>, body: unknown) {
    const reply = await forwardGd3(method, path, query, body, {
      tenant: principal.tenantId,
      client: '',
      clientScope: principal.tenantWide ? TENANT_WIDE_SCOPE : [...principal.clientIds],
      actor: principal.userId,
      kind: 'staff',
      requestId: randomUUID(),
    });
    if (reply.status >= 400) {
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_assets_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async createJob(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-assets/jobs', {}, { ...body, client_id: clientId });
  }

  async getJob(staff: StaffJwtPayload | undefined, jobId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-assets/jobs/${jobId}`, { client_id: clientId }, null);
  }

  async importAsset(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-assets/import', {}, { ...body, client_id: clientId });
  }

  async list(staff: StaffJwtPayload | undefined, itemId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-assets/items/${itemId}`, { client_id: clientId }, null);
  }

  async crop(staff: StaffJwtPayload | undefined, assetId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-assets/${assetId}/crop`, {}, { ...body, client_id: clientId });
  }

  async select(staff: StaffJwtPayload | undefined, assetId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-assets/${assetId}/select`, {}, { ...body, client_id: clientId });
  }

  async review(staff: StaffJwtPayload | undefined, assetId: string, body: Body) {
    const principal = await this.gate(staff, true);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-assets/${assetId}/review`, {}, { ...body, client_id: clientId });
  }

  async preview(staff: StaffJwtPayload | undefined, assetId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-assets/${assetId}/preview`, { client_id: clientId }, null);
  }

  async signedUrl(staff: StaffJwtPayload | undefined, assetId: string, query: Body) {
    const principal = await this.gate(staff, false);
    const clientId = this.clientOf(principal, query.client_id);
    const reply = await this.forward(principal, 'POST', `/content-assets/${assetId}/signed-url`, {}, { client_id: clientId }) as {
      url?: { asset_id?: string; exp?: number; sig?: string };
    };
    const signed = reply.url ?? {};
    const params = new URLSearchParams({
      tenant_id: principal.tenantId,
      client_id: clientId,
      asset_id: assetId,
      exp: String(signed.exp ?? ''),
      sig: String(signed.sig ?? ''),
    });
    return { ...reply, download: `/api/v1/meta-agent/content-assets/file?${params.toString()}` };
  }
}
