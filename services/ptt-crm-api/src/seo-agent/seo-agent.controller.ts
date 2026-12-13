import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { isSuperAdminPositionCode } from '../staff-client-scope/staff-client-scope.util';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { resolveStaffClientScope, StaffScopedRequest } from '../staff-client-scope/staff-client-scope.http.util';
import { staffHasSeoSettings, StaffSeoSettingsGuard, StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoImportBundle } from './seo-excel';
import { SeoAgentService } from './seo-agent.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoAgentController {
  constructor(
    private readonly seo: SeoAgentService,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private async scope(req: StaffScopedRequest) {
    return resolveStaffClientScope(req, this.clientScope);
  }

  @Get('templates')
  templates() {
    return { data: this.seo.templates(), errors: [] };
  }

  @Get('prompt-catalog')
  catalog(@Query('industry') industry?: string) {
    return { data: this.seo.promptCatalog(industry), errors: [] };
  }

  @Get('items')
  async items(@Req() req: StaffScopedRequest, @Query('status') status?: string) {
    const data = await this.seo.listItems(await this.scope(req), status || null);
    return { data, errors: [] };
  }

  @Get('items/:id')
  async item(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.getItem(id, await this.scope(req)), errors: [] };
  }

  @Post('items/:id/approve')
  @UseGuards(StaffAutomationApproverGuard)
  async approve(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: { note?: string }) {
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { data: await this.seo.decide(id, await this.scope(req), me.position_code ?? null, 'approved', body.note ?? null, me.email, me.id), errors: [] };
  }

  @Post('items/:id/reject')
  @UseGuards(StaffAutomationApproverGuard)
  async reject(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: { note?: string }) {
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return { data: await this.seo.decide(id, await this.scope(req), me.position_code ?? null, 'rejected', body.note ?? null, me.email), errors: [] };
  }

  @Get('sites')
  async sites(@Req() req: StaffScopedRequest) {
    const scope = await this.scope(req);
    return { data: await this.seo.listSites(scope), errors: [] };
  }

  @Post('import/preview')
  async preview(@Req() req: StaffScopedRequest, @Body() body: { xlsx_base64?: string }) {
    const buffer = Buffer.from(String(body.xlsx_base64 || ''), 'base64');
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    return { data: await this.seo.previewImport(buffer, me?.position_code ?? null), errors: [] };
  }

  @Post('import/commit')
  @UseGuards(StaffSeoSettingsGuard)
  async commit(@Req() req: StaffScopedRequest, @Body() body: { xlsx_base64?: string }) {
    const buffer = Buffer.from(String(body.xlsx_base64 || ''), 'base64');
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    return { data: await this.seo.commitImport(buffer, await this.scope(req), me?.email ?? null, me?.position_code ?? null), errors: [] };
  }

  @Get('clients')
  async clients(@Req() req: StaffScopedRequest, @Query('q') q?: string) {
    return { data: await this.seo.searchClients(q || '', await this.scope(req)), errors: [] };
  }

  @Get('customers')
  async customers(@Req() req: StaffScopedRequest, @Query('q') q?: string) {
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    const canOnboard = me ? staffHasSeoSettings(me.caps ?? []) : false;
    return { data: await this.seo.searchCustomers(q || '', await this.scope(req), canOnboard), errors: [] };
  }

  @Get('customers/:id/projects')
  async customerProjects(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.customerProjects(id, await this.scope(req)), errors: [] };
  }

  @Post('customers/:id/projects')
  @UseGuards(StaffSeoSettingsGuard)
  async createProject(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: { name?: string }) {
    return { data: await this.seo.createCustomerProject(id, String(body.name || ''), await this.scope(req)), errors: [] };
  }

  @Get('budget-preview')
  async budgetPreview(@Req() req: StaffScopedRequest) {
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    const code = me?.position_code ?? null;
    if (!isAutomationApprover(code) && !isSuperAdminPositionCode(code)) {
      throw new ForbiddenException({ error: 'budget_preview_denied', message: 'Chỉ CEO, Marketing Leader hoặc super-admin xem được trần.' });
    }
    return { data: await this.seo.budgetPreview(), errors: [] };
  }

  @Get('sites/:id/keywords')
  async keywords(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.listKeywords(id, await this.scope(req)), errors: [] };
  }

  @Get('sites/:id/prompts')
  async prompts(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.listPrompts(id, await this.scope(req)), errors: [] };
  }

  @Post('sites/:id/prompts')
  @UseGuards(StaffSeoSettingsGuard)
  async addPrompt(
    @Req() req: StaffScopedRequest,
    @Param('id') id: string,
    @Body() body: { prompt_text?: string; industry?: string | null; intent?: string | null; priority?: number },
  ) {
    return {
      data: await this.seo.savePrompt(id, await this.scope(req), {
        promptText: String(body.prompt_text || ''),
        industry: body.industry ?? null,
        intent: body.intent ?? null,
        priority: Number(body.priority || 2),
      }),
      errors: [],
    };
  }

  @Patch('sites/:id/prompts/:promptId')
  @UseGuards(StaffSeoSettingsGuard)
  async editPrompt(
    @Req() req: StaffScopedRequest,
    @Param('id') id: string,
    @Param('promptId') promptId: string,
    @Body() body: { prompt_text?: string; industry?: string | null; intent?: string | null; priority?: number },
  ) {
    return {
      data: await this.seo.editPrompt(id, promptId, await this.scope(req), {
        promptText: String(body.prompt_text || ''),
        industry: body.industry ?? null,
        intent: body.intent ?? null,
        priority: Number(body.priority || 2),
      }),
      errors: [],
    };
  }

  @Delete('sites/:id/prompts/:promptId')
  @UseGuards(StaffSeoSettingsGuard)
  async removePrompt(@Req() req: StaffScopedRequest, @Param('id') id: string, @Param('promptId') promptId: string) {
    return { data: await this.seo.removePrompt(id, promptId, await this.scope(req)), errors: [] };
  }

  @Get('sites/:id/test-runs')
  async testRuns(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.listTestRuns(id, await this.scope(req)), errors: [] };
  }

  @Post('sites/:id/test-run')
  @UseGuards(StaffAutomationApproverGuard)
  async testRun(@Req() req: StaffScopedRequest, @Param('id') id: string, @Body() body: { workflow_code?: string }) {
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    return {
      data: await this.seo.testRun(id, String(body.workflow_code || ''), await this.scope(req), me.email),
      errors: [],
    };
  }

  @Post('onboarding')
  @UseGuards(StaffSeoSettingsGuard)
  async onboard(@Req() req: StaffScopedRequest, @Body() body: SeoImportBundle) {
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    return { data: await this.seo.onboard(body, await this.scope(req), me?.email ?? null, me?.position_code ?? null), errors: [] };
  }

  @Post('templates/:code/instantiate')
  @UseGuards(StaffSeoSettingsGuard)
  async instantiate(
    @Req() req: StaffScopedRequest,
    @Param('code') code: string,
    @Body() body: { customer_id?: string; project_id?: string | null; client_id?: string | null; site_id?: string | null },
  ) {
    const me = req.staffUser ? await this.staffAuth.me(req.staffUser) : null;
    return {
      data: await this.seo.instantiate(code, {
        customerId: String(body.customer_id || ''),
        projectId: body.project_id ?? null,
        clientId: body.client_id ?? null,
        siteId: body.site_id ?? null,
      }, await this.scope(req), me?.email ?? null),
      errors: [],
    };
  }

  @Get('export.xlsx')
  async exportXlsx(
    @Req() req: StaffScopedRequest,
    @Res() res: Response,
    @Query('customer_id') customerId?: string,
    @Query('project_ids') projectIds?: string,
    @Query('site_id') siteId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('types') types?: string,
    @Query('statuses') statuses?: string,
    @Query('include_history') includeHistory?: string,
    @Query('include_summary_chart') includeChart?: string,
  ) {
    const buffer = await this.seo.exportWorkbook(await this.scope(req), {
      customerId: String(customerId || ''),
      siteId: siteId || null,
      seoProjectIds: (projectIds || '').split(',').map((id) => id.trim()).filter(Boolean),
      statuses: (statuses || '').split(',').map((id) => id.trim()).filter(Boolean),
      types: (types || '').split(',').map((id) => id.trim()).filter(Boolean),
      from: from || null,
      to: to || null,
      includeHistory: includeHistory !== '0',
      includeChart: includeChart !== '0',
    });
    const named = await this.seo.customerLabel(String(customerId || ''));
    const slug = named.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'khach-hang';
    const fromDay = from || '';
    const toDay = to || '';
    const filename = fromDay && toDay ? `SEO-Agent_${slug}_${fromDay}_${toDay}.xlsx` : `SEO-Agent_${slug}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  }

  @Get('import/template.xlsx')
  async templateXlsx(@Res() res: Response) {
    const buffer = await this.seo.templateWorkbook();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="mau-dau-vao-seo-geo.xlsx"');
    res.send(buffer);
  }

  @Get('reports')
  async reports(
    @Req() req: StaffScopedRequest,
    @Query('customer_id') customerId?: string,
    @Query('project_id') projectId?: string,
    @Query('project_ids') projectIds?: string,
    @Query('week') week?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const ids = [projectId, ...(projectIds || '').split(',')].map((id) => (id || '').trim()).filter(Boolean);
    const page = await this.seo.listReports(await this.scope(req), {
      customerId: customerId || null,
      projectIds: ids,
      week: week || null,
      limit: limit ? Number(limit) : 25,
      offset: offset ? Number(offset) : 0,
    });
    return { data: page.rows, meta: { total: page.total, limit: page.limit, offset: page.offset }, errors: [] };
  }

  @Get('reports/:id')
  async report(@Req() req: StaffScopedRequest, @Param('id') id: string) {
    return { data: await this.seo.getReport(id, await this.scope(req)), errors: [] };
  }

  @Post('reports/generate')
  @UseGuards(StaffSeoSettingsGuard)
  async generate(
    @Req() req: StaffScopedRequest,
    @Body() body: { site_id?: string | null; customer_id?: string; client_id?: string | null; project_id?: string | null; project_ids?: string[]; week?: string | null; customer_name?: string; domain?: string },
  ) {
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    const projectIds = [...(body.project_ids ?? []), body.project_id].filter((id): id is string => Boolean(id));
    return {
      data: await this.seo.generateReport({
        siteId: body.site_id ?? null,
        customerId: String(body.customer_id || ''),
        clientId: body.client_id ?? null,
        projectIds,
        week: body.week ?? null,
        requestedBy: me.id,
      }, await this.scope(req)),
      errors: [],
    };
  }

  @Get('reports/:id/pdf')
  async pdf(@Req() req: StaffScopedRequest, @Param('id') id: string, @Res() res: Response) {
    const buffer = await this.seo.reportPdf(id, await this.scope(req));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bao-cao-tuan-${id}.pdf"`);
    res.send(buffer);
  }

  @Get('reports/:id/pptx')
  async pptx(@Req() req: StaffScopedRequest, @Param('id') id: string, @Res() res: Response) {
    const buffer = await this.seo.reportPptx(id, await this.scope(req));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    res.setHeader('Content-Disposition', `attachment; filename="bao-cao-tuan-${id}.pptx"`);
    res.send(buffer);
  }
}
