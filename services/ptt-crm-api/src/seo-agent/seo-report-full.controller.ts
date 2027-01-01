import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoReportFullService } from './seo-report-full.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoReportFullController {
  constructor(
    private readonly reports: SeoReportFullService,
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

  @Get('reports/full/acceptance')
  async listAcceptance(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
  ) {
    const scope = await this.scope(req);
    return { data: await this.reports.listAcceptance(String(customerId ?? ''), period, scope), errors: [] };
  }

  @Post('reports/full/acceptance')
  @UseGuards(StaffSeoWriteGuard)
  async saveAcceptance(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.saveAcceptance(body ?? {}, scope, who.email), errors: [] };
  }

  @Post('reports/full/acceptance/:id/approve')
  async approveAcceptance(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.decideAcceptance(id, 'approved', scope, who.email, who.position), errors: [] };
  }

  @Post('reports/full/acceptance/:id/reject')
  async rejectAcceptance(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.decideAcceptance(id, 'rejected', scope, who.email, who.position), errors: [] };
  }
}
