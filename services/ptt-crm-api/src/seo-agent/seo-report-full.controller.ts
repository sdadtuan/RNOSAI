import { Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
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

  @Get('reports/full/preview')
  async preview(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('version') version?: string,
  ) {
    const scope = await this.scope(req);
    return { data: await this.reports.preview(String(customerId ?? ''), period, scope, version), errors: [] };
  }

  @Post('reports/full/snapshots')
  @UseGuards(StaffSeoWriteGuard)
  async close(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.closeSnapshot(String(body.customer_id ?? ''), String(body.period ?? ''), scope, who.email), errors: [] };
  }

  @Post('reports/full/snapshots/:version/submit')
  @UseGuards(StaffSeoWriteGuard)
  async submit(@Req() req: StaffScopedRequest, @Param('version') version: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.submit(String(body.customer_id ?? ''), String(body.period ?? ''), Number(version), scope, who.email), errors: [] };
  }

  @Post('reports/full/snapshots/:version/approve')
  async approve(@Req() req: StaffScopedRequest, @Param('version') version: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.approve(String(body.customer_id ?? ''), String(body.period ?? ''), Number(version), scope, who.email, who.position), errors: [] };
  }

  @Post('reports/full/snapshots/:version/reject')
  async reject(@Req() req: StaffScopedRequest, @Param('version') version: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.reject(String(body.customer_id ?? ''), String(body.period ?? ''), Number(version), scope, who.email, who.position, String(body.reason ?? '')), errors: [] };
  }

  @Post('reports/full/snapshots/:version/withdraw')
  async withdraw(@Req() req: StaffScopedRequest, @Param('version') version: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    const scope = await this.scope(req);
    return { data: await this.reports.withdraw(String(body.customer_id ?? ''), String(body.period ?? ''), Number(version), scope, who.email, who.position, String(body.reason ?? '')), errors: [] };
  }

  @Get('reports/full/snapshots/:version/export.pdf')
  async exportPdf(
    @Req() req: StaffScopedRequest,
    @Res() res: Response,
    @Param('version') version: string,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('official') official?: string,
  ) {
    const scope = await this.scope(req);
    const file = await this.reports.exportPdf(String(customerId ?? ''), period, Number(version), scope, official === '1' || official === 'true');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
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
