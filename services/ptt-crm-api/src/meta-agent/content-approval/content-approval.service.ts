import { ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { forwardGd3 } from '../meta-gd3-forward';
import { TENANT_WIDE_SCOPE } from '../meta-gd3-signature';
import { MetaPrincipal, MetaPrincipalService } from '../meta-principal.service';
import {
  CA3_CAP,
  CALENDAR_MANAGE_CAP,
  CONTENT_APPROVAL_DISABLED,
  CRISIS_CAP,
  DELEGATION_CAP,
  EXPEDITE_CAP,
  HOURS_CAP,
  UUID_RE,
  canRaiseLevel,
  canReadApprovals,
  contentApprovalEnabled,
  contentComplianceEnabled,
} from './content-approval.rules';

type Body = Record<string, unknown>;

/** E6. Nest checks the session and forwards a signed call. Python rechecks rights from the database. */
@Injectable()
export class ContentApprovalService {
  constructor(private readonly principals: MetaPrincipalService) {}

  private async gate(staff: StaffJwtPayload | undefined, cap: string | 'read' | 'raise'): Promise<MetaPrincipal> {
    if (!contentApprovalEnabled()) throw new NotFoundException({ error: CONTENT_APPROVAL_DISABLED });
    const principal = await this.principals.resolve(staff);
    const allowed = cap === 'read' ? canReadApprovals(principal.caps) : cap === 'raise' ? canRaiseLevel(principal.caps) : principal.caps.has(cap);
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

  private requireCompliance(): void {
    if (!contentComplianceEnabled()) throw new HttpException({ error: 'content_compliance_disabled' }, 409);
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
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_approval_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  async queue(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, 'read');
    const forwarded: Record<string, unknown> = {};
    if (typeof query.client_id === 'string' && query.client_id) forwarded.client_id = this.clientOf(principal, query.client_id);
    if (typeof query.level === 'string' && query.level) forwarded.level = query.level;
    return this.forward(principal, 'GET', '/content-approvals', forwarded, null);
  }

  async detail(staff: StaffJwtPayload | undefined, id: string, query: Body) {
    const principal = await this.gate(staff, 'read');
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', `/content-approvals/${this.uuidOf(id)}`, { client_id: clientId }, null);
  }

  async me(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff, 'read');
    return this.forward(principal, 'GET', '/content-approvals/me', {}, null);
  }

  async delegations(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, DELEGATION_CAP);
    const forwarded: Record<string, unknown> = {};
    if (typeof query.client_id === 'string' && query.client_id) forwarded.client_id = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', '/content-approvals/delegations', forwarded, null);
  }

  async templates(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, CA3_CAP);
    const forwarded: Record<string, unknown> = {};
    if (typeof query.client_id === 'string' && query.client_id) forwarded.client_id = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', '/content-approvals/templates', forwarded, null);
  }

  async crisis(staff: StaffJwtPayload | undefined, query: Body) {
    const principal = await this.gate(staff, 'read');
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(principal, 'GET', '/content-approvals/crisis', { client_id: clientId }, null);
  }

  async asset(staff: StaffJwtPayload | undefined, id: string, assetId: string, query: Body) {
    const principal = await this.gate(staff, 'read');
    const clientId = this.clientOf(principal, query.client_id);
    return this.forward(
      principal,
      'GET',
      `/content-approvals/${this.uuidOf(id)}/assets/${this.uuidOf(assetId)}`,
      { client_id: clientId },
      null,
    );
  }

  async submit(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, CALENDAR_MANAGE_CAP);
    this.requireCompliance();
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/submit', {}, { ...body, client_id: clientId });
  }

  async decide(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, 'read');
    this.requireCompliance();
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-approvals/${this.uuidOf(id)}/decide`, {}, {
      client_id: clientId,
      decision: body.decision,
      cycle_id: body.cycle_id,
      fingerprint: body.fingerprint,
      reason: body.reason,
      variant_id: body.variant_id,
    });
  }

  async raiseLevel(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, 'raise');
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/raise-level', {}, { ...body, client_id: clientId });
  }

  async expedite(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, CALENDAR_MANAGE_CAP);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/expedite', {}, { ...body, client_id: clientId });
  }

  async confirmExpedite(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, EXPEDITE_CAP);
    this.requireCompliance();
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', `/content-approvals/${this.uuidOf(id)}/expedite-confirm`, {}, {
      client_id: clientId,
      reason: body.reason,
    });
  }

  async exportPackage(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, CALENDAR_MANAGE_CAP);
    this.requireCompliance();
    const clientId = this.clientOf(principal, body.client_id);
    const reply = await this.forward(principal, 'POST', `/content-approvals/${this.uuidOf(id)}/export`, {}, { client_id: clientId });
    const packed = reply && typeof reply === 'object' ? (reply as { package?: { assets?: Array<Record<string, unknown>> } }) : null;
    for (const asset of packed?.package?.assets ?? []) {
      const assetId = typeof asset.id === 'string' ? asset.id : '';
      asset.download = `/api/v1/meta-agent/content-approvals/${id}/assets/${assetId}?client_id=${clientId}`;
    }
    return reply;
  }

  async calendar(staff: StaffJwtPayload | undefined) {
    const principal = await this.gate(staff, HOURS_CAP);
    return this.forward(principal, 'GET', '/content-approvals/calendar', {}, null);
  }

  async saveCalendar(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, HOURS_CAP);
    return this.forward(principal, 'POST', '/content-approvals/calendar', {}, body);
  }

  async holiday(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, HOURS_CAP);
    return this.forward(principal, 'POST', '/content-approvals/holidays', {}, body);
  }

  async deleteHoliday(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, HOURS_CAP);
    return this.forward(principal, 'POST', '/content-approvals/holidays/delete', {}, body);
  }

  async delegation(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, DELEGATION_CAP);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/delegations', {}, { ...body, client_id: clientId });
  }

  async revoke(staff: StaffJwtPayload | undefined, id: string, body: Body) {
    const principal = await this.gate(staff, DELEGATION_CAP);
    return this.forward(principal, 'POST', `/content-approvals/delegations/${this.uuidOf(id)}/revoke`, {}, { reason: body.reason });
  }

  async crisisEnable(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, CRISIS_CAP);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/crisis/enable', {}, { client_id: clientId, reason: body.reason });
  }

  async crisisReopen(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, CA3_CAP);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/crisis/reopen', {}, { client_id: clientId, reason: body.reason });
  }

  async approveTemplate(staff: StaffJwtPayload | undefined, body: Body) {
    const principal = await this.gate(staff, CA3_CAP);
    const clientId = this.clientOf(principal, body.client_id);
    return this.forward(principal, 'POST', '/content-approvals/templates/approve', {}, {
      client_id: clientId,
      template_id: body.template_id,
    });
  }
}
