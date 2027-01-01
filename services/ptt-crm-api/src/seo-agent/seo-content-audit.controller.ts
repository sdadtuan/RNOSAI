import { Body, Controller, ForbiddenException, Get, NotFoundException, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoContentAuditService } from './seo-content-audit.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { assertClientAllowed } from './seo-scope.util';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoContentAuditController {
  constructor(
    private readonly content: SeoContentAuditService,
    private readonly monthly: SeoMonthlyReportRepository,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private async assertCustomer(req: StaffScopedRequest, customerId: string): Promise<void> {
    const customer = await this.monthly.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: customerId });
    const scope = await resolveStaffClientScope(req, this.clientScope);
    if (scope.restricted && !customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
  }

  private async actor(req: StaffScopedRequest): Promise<{ email: string; position: string | null }> {
    if (!req.staffUser) return { email: 'internal', position: null };
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { email: me.email, position: me.position_code ?? null };
  }

  @Get('reports/content-audit')
  async audit(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('page_type') pageType?: string,
  ) {
    const id = String(customerId ?? '');
    await this.assertCustomer(req, id);
    return { data: await this.content.readForCustomer(id, String(period ?? ''), pageType || undefined), errors: [] };
  }

  @Get('reports/content-period')
  async period(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
  ) {
    const id = String(customerId ?? '');
    await this.assertCustomer(req, id);
    return { data: await this.content.readForCustomer(id, String(period ?? '')), errors: [] };
  }

  @Post('reports/content-plan')
  @UseGuards(StaffSeoWriteGuard)
  async savePlan(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const id = String(body.customer_id ?? '');
    await this.assertCustomer(req, id);
    const who = await this.actor(req);
    return { data: await this.content.savePlan(id, String(body.period ?? ''), body.planned_count, body.note, who.email), errors: [] };
  }

  @Post('reports/content-plan/approve')
  async approve(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const id = String(body.customer_id ?? '');
    await this.assertCustomer(req, id);
    const who = await this.actor(req);
    return { data: await this.content.decidePlan(id, String(body.period ?? ''), 'approved', who.email, who.position), errors: [] };
  }

  @Post('reports/content-plan/reject')
  async reject(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const id = String(body.customer_id ?? '');
    await this.assertCustomer(req, id);
    const who = await this.actor(req);
    return { data: await this.content.decidePlan(id, String(body.period ?? ''), 'rejected', who.email, who.position), errors: [] };
  }
}
