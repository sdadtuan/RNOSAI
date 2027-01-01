import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoKeywordMappingController {
  constructor(
    private readonly mapping: SeoKeywordMappingService,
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

  @Get('reports/keyword-mapping')
  async screen(@Req() req: StaffScopedRequest, @Query('customer_id') customerId?: string, @Query('period') period?: string) {
    return { data: await this.mapping.readForCustomer(String(customerId ?? ''), String(period ?? ''), await this.scope(req)), errors: [] };
  }

  @Get('reports/keyword-sources')
  async sources(@Req() req: StaffScopedRequest, @Query('customer_id') customerId?: string, @Query('keywords') keywords?: string) {
    const list = String(keywords ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    return { data: await this.mapping.keywordSources(String(customerId ?? ''), list, await this.scope(req)), errors: [] };
  }

  @Post('reports/keyword-mapping/suggest')
  @UseGuards(StaffSeoWriteGuard)
  async suggest(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.mapping.suggest(String(body.customer_id ?? ''), String(body.period ?? ''), await this.scope(req), who.email), errors: [] };
  }

  @Post('reports/keyword-mapping/copy-previous')
  @UseGuards(StaffSeoWriteGuard)
  async copy(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.mapping.copyPrevious(String(body.customer_id ?? ''), String(body.period ?? ''), await this.scope(req), who.email), errors: [] };
  }

  @Post('reports/keyword-mapping/:id/confirm')
  @UseGuards(StaffSeoWriteGuard)
  async confirm(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.mapping.confirm(id, String(body.target_url ?? ''), await this.scope(req), who.email), errors: [] };
  }

  @Post('reports/keyword-mapping/:id/approve')
  async approve(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.mapping.decide(id, 'approved', await this.scope(req), who.email, who.position), errors: [] };
  }

  @Post('reports/keyword-mapping/:id/reject')
  async reject(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.mapping.decide(id, 'rejected', await this.scope(req), who.email, who.position), errors: [] };
  }
}
