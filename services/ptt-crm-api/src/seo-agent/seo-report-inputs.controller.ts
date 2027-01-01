import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoReportInputsService } from './seo-report-inputs.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoReportInputsController {
  constructor(
    private readonly inputs: SeoReportInputsService,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private async scope(req: StaffScopedRequest) {
    return resolveStaffClientScope(req, this.clientScope);
  }

  private async actor(req: StaffScopedRequest): Promise<{ email: string; position: string | null }> {
    if (!req.staffUser) return { email: 'internal', position: null };
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { email: me.email, position: me.position_code ?? null };
  }

  @Get('reports/manual-inputs')
  async list(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('period') period?: string,
    @Query('input_type') inputType?: string,
  ) {
    return { data: await this.inputs.listManualInputs({ customerId, period, inputType }, await this.scope(req)), errors: [] };
  }

  @Post('reports/manual-inputs')
  @UseGuards(StaffSeoWriteGuard)
  async create(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.inputs.createManualInput(body, await this.scope(req), who.email), errors: [] };
  }

  @Patch('reports/manual-inputs/:id')
  @UseGuards(StaffSeoWriteGuard)
  async update(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    const who = await this.actor(req);
    return { data: await this.inputs.updateManualInput(id, body, await this.scope(req), who.email), errors: [] };
  }

  @Post('reports/manual-inputs/:id/approve')
  async approve(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.inputs.decideManualInput(id, 'approved', await this.scope(req), who.email, who.position), errors: [] };
  }

  @Post('reports/manual-inputs/:id/reject')
  async reject(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    const who = await this.actor(req);
    return { data: await this.inputs.decideManualInput(id, 'rejected', await this.scope(req), who.email, who.position), errors: [] };
  }

  @Get('reports/source-status')
  async sourceStatus(@Req() req: StaffScopedRequest, @Query('customer_id') customerId: string, @Query('period') period: string) {
    return { data: await this.inputs.listSourceStatus(customerId, period, await this.scope(req)), errors: [] };
  }

  @Put('reports/source-status')
  @UseGuards(StaffSeoWriteGuard)
  async upsertSourceStatus(@Req() req: StaffScopedRequest, @Body() body: Record<string, unknown>) {
    return { data: await this.inputs.upsertSourceStatus(body, await this.scope(req)), errors: [] };
  }
}
