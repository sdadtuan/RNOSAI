import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoAiVisibilityService } from './seo-ai-visibility.service';
import { assertClientAllowed } from './seo-scope.util';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoAiVisibilityController {
  constructor(
    private readonly visibility: SeoAiVisibilityService,
    private readonly monthly: SeoMonthlyReportRepository,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private scope(req: StaffScopedRequest) {
    return resolveStaffClientScope(req, this.clientScope);
  }

  private async actor(req: StaffScopedRequest) {
    if (!req.staffUser) return { email: 'internal', position: null as string | null };
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { email: me.email, position: me.position_code ?? null };
  }

  private async assertScope(req: StaffScopedRequest, customerId: string) {
    const customer = await this.monthly.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: customerId });
    const scope = await this.scope(req);
    if (scope.restricted && !customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return scope;
  }

  @Get('reports/ai-visibility')
  async screen(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('platform') platform?: string,
  ) {
    const id = String(customerId ?? '');
    const scope = await this.assertScope(req, id);
    return { data: await this.visibility.readForCustomer(id, String(period ?? ''), String(platform ?? ''), scope), errors: [] };
  }

  @Post('reports/ai-overview/screenshots')
  @UseGuards(StaffSeoWriteGuard)
  async create(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const customerId = String(body.customer_id ?? '');
    const scope = await this.assertScope(req, customerId);
    return { data: await this.visibility.createScreenshot(body, scope, who.email), errors: [] };
  }

  @Post('reports/ai-overview/screenshots/:id/approve')
  async approve(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.visibility.decideScreenshot(id, 'approved', await this.scope(req), who.email, who.position), errors: [] };
  }

  @Post('reports/ai-overview/screenshots/:id/reject')
  async reject(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.visibility.decideScreenshot(id, 'rejected', await this.scope(req), who.email, who.position), errors: [] };
  }
}
