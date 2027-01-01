import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoCompetitorMetricsController {
  constructor(
    private readonly metrics: SeoCompetitorMetricsService,
    private readonly clientScope: StaffClientScopeService,
  ) {}

  @Get('reports/competitor-metrics')
  async screen(@Req() req: StaffScopedRequest, @Query('customer_id') customerId?: string, @Query('period') period?: string) {
    const scope = await resolveStaffClientScope(req, this.clientScope);
    return { data: await this.metrics.readForCustomer(String(customerId ?? ''), String(period ?? ''), scope), errors: [] };
  }
}
