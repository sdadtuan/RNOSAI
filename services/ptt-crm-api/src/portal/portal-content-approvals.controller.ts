import { Body, Controller, ForbiddenException, Get, HttpException, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { forwardGd3 } from '../meta-agent/meta-gd3-forward';
import { contentApprovalEnabled } from '../meta-agent/content-approval/content-approval.rules';
import { PortalJwtGuard, PortalUser } from './portal-jwt.guard';
import type { PortalJwtPayload } from './portal-jwt.util';

type Body_ = Record<string, unknown>;

/** Portal CA3. Only role=approver. client_id comes from the JWT, never from the request. */
@Controller('api/v1/portal/meta/content-approvals')
@UseGuards(PortalJwtGuard)
export class PortalContentApprovalsController {
  constructor(private readonly config: AppConfigService) {}

  private assertOn(): void {
    if (!contentApprovalEnabled()) throw new NotFoundException({ error: 'content_approval_disabled' });
  }

  private assertApprover(user: PortalJwtPayload | undefined): PortalJwtPayload {
    if (!user || user.role !== 'approver') throw new ForbiddenException({ error: 'approver_required' });
    return user;
  }

  private async tenantOf(clientId: string): Promise<string> {
    const pool = new Pool({ connectionString: this.config.databaseUrl, max: 1 });
    try {
      const found = await pool.query(`SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid`, [clientId]);
      const tenantId = (found.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '';
      if (!tenantId) throw new ForbiddenException({ error: 'client_scope_denied' });
      return tenantId;
    } finally {
      await pool.end();
    }
  }

  private async forward(user: PortalJwtPayload, method: 'GET' | 'POST', path: string, body: unknown): Promise<unknown> {
    const tenant = await this.tenantOf(user.client_id);
    const reply = await forwardGd3(method, path, {}, body, {
      tenant,
      client: user.client_id,
      clientScope: [user.client_id],
      actor: user.sub,
      kind: 'client',
      requestId: randomUUID(),
    });
    if (reply.status >= 400) {
      const payload = reply.body && typeof reply.body === 'object' ? reply.body : { error: 'content_approval_failed' };
      throw new HttpException(payload, reply.status);
    }
    return reply.body;
  }

  @Get()
  async list(@PortalUser() user: PortalJwtPayload | undefined) {
    this.assertOn();
    const approver = this.assertApprover(user);
    return this.forward(approver, 'GET', '/content-approvals/portal', null);
  }

  @Get(':id')
  async detail(@PortalUser() user: PortalJwtPayload | undefined, @Param('id') id: string) {
    this.assertOn();
    const approver = this.assertApprover(user);
    return this.forward(approver, 'GET', `/content-approvals/portal/${id}`, null);
  }

  @Post(':id/decide')
  async decide(@PortalUser() user: PortalJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    this.assertOn();
    const approver = this.assertApprover(user);
    return this.forward(approver, 'POST', `/content-approvals/portal/${id}/decide`, {
      decision: body?.decision,
      cycle_id: body?.cycle_id,
      fingerprint: body?.fingerprint,
      reason: body?.reason,
    });
  }
}
