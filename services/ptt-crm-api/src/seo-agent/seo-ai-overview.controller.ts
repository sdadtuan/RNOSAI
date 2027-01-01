import { Controller, ForbiddenException, Get, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { assertClientAllowed } from './seo-scope.util';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoAiOverviewController {
  constructor(
    private readonly overview: SeoAiOverviewService,
    private readonly monthly: SeoMonthlyReportRepository,
    private readonly clientScope: StaffClientScopeService,
  ) {}

  @Get('reports/ai-overview')
  async screen(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
  ) {
    const id = String(customerId ?? '');
    const customer = await this.monthly.customerSites(id);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: id });
    const scope = await resolveStaffClientScope(req, this.clientScope);
    if (scope.restricted && !customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return { data: await this.overview.readForCustomer(id, String(period ?? ''), scope), errors: [] };
  }
}
