import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { FeatureFlagsRuntimeService } from '../feature-flags/feature-flags.runtime';
import { PortalJwtGuard } from './portal-jwt.guard';
import type { PortalJwtPayload } from './portal-jwt.util';

/** Portal cannot call the staff effective endpoint. Returns booleans only. */
@Controller('api/v1/portal/feature-flags')
@UseGuards(PortalJwtGuard)
export class PortalFeatureFlagsController {
  constructor(private readonly runtime: FeatureFlagsRuntimeService) {}

  @Get('effective')
  async effective(@Req() req: Request & { portalUser?: PortalJwtPayload; user?: PortalJwtPayload }) {
    const clientId = String(req.portalUser?.client_id ?? '');
    if (!clientId) return { flags: {} };
    const tenantId = await this.runtime.tenantForClient(clientId);
    if (!tenantId) return { flags: {} };
    await this.runtime.primeTenant(tenantId);
    const flags: Record<string, boolean> = {};
    this.runtime.runWithTenant(tenantId, () => {
      flags.PTT_META_AGENT_CONTENT_APPROVAL_ENABLED = this.runtime.effectiveSync(
        'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED',
      ).enabled;
      flags.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED = flags.PTT_META_AGENT_CONTENT_APPROVAL_ENABLED;
    });
    return { flags };
  }
}
