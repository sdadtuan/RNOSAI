import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoTrendsService } from './seo-trends.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoTrendsController {
  constructor(
    private readonly trends: SeoTrendsService,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}
  private scope(req: StaffScopedRequest) { return resolveStaffClientScope(req, this.clientScope); }
  private async actor(req: StaffScopedRequest) {
    if (!req.staffUser) return { email: 'internal', position: null as string | null };
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { email: me.email, position: me.position_code ?? null };
  }
  @Get('reports/trends')
  async screen(@Req() req: StaffScopedRequest, @Query('customer_id') customerId?: string, @Query('period') period?: string) {
    return { data: await this.trends.readForCustomer(String(customerId ?? ''), String(period ?? ''), await this.scope(req)), errors: [] };
  }
  @Post('reports/trends/csv')
  @UseGuards(StaffSeoWriteGuard)
  async csv(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.trends.importCsv(body, await this.scope(req), who.email), errors: [] };
  }
  @Post('reports/trends/csv/:id/approve')
  async approve(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.trends.decideCsv(id, 'approved', await this.scope(req), who.email, who.position), errors: [] };
  }
}
