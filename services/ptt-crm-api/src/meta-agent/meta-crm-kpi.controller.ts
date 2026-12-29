import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { PortalJwtGuard, PortalUser } from '../portal/portal-jwt.guard';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaCrmKpiService } from './meta-crm-kpi.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Controller('api/v1/meta-agent/crm')
@UseGuards(StaffOnlyGuard)
export class MetaCrmKpiController {
  constructor(private readonly kpi: MetaCrmKpiService) {}

  @Get('cpql')
  cpql(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Query() query: { client_id?: string; date_from?: string; date_to?: string; level?: string },
  ) {
    return this.kpi.cpql(staff, query ?? {});
  }

  @Get('revenue-reconciliation')
  revenue(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Query() query: { client_id?: string; date_from?: string; date_to?: string },
  ) {
    return this.kpi.revenueReconciliation(staff, query ?? {});
  }
}

@Controller('api/v1/portal/meta')
@UseGuards(PortalJwtGuard)
export class PortalCrmKpiController {
  constructor(private readonly kpi: MetaCrmKpiService) {}

  @Get('crm-kpis')
  kpis(@PortalUser() user: PortalJwtPayload, @Query() query: { date_from?: string; date_to?: string }) {
    return this.kpi.portalCrmKpis(user, query ?? {});
  }
}
