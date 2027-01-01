import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { assertClientAllowed } from './seo-scope.util';
import { ForbiddenException, NotFoundException } from '@nestjs/common';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoGscIndexController {
  constructor(
    private readonly indexing: SeoGscIndexService,
    private readonly monthly: SeoMonthlyReportRepository,
    private readonly clientScope: StaffClientScopeService,
  ) {}

  @Get('reports/indexing')
  async indexingScreen(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('status') status?: string,
  ) {
    const id = String(customerId ?? '');
    const customer = await this.monthly.customerSites(id);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: id });
    const scope = await resolveStaffClientScope(req, this.clientScope);
    if (scope.restricted && !customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return { data: await this.indexing.readForCustomer(id, String(period ?? ''), status), errors: [] };
  }
}
