import {Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors, Query } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Request, Response } from 'express';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffMarketingPlansViewGuard } from '../marketing-plans/guards/staff-marketing-plans.guard';
import { MarketingExecutionService, type MxActor } from './marketing-execution.service';

type MxReq = Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' };

@Controller('api/crm/execution')
@UseGuards(StaffOrInternalKeyGuard, StaffMarketingPlansViewGuard)
export class MarketingExecutionController {
  constructor(
    private readonly svc: MarketingExecutionService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private async actor(req: MxReq): Promise<MxActor> {
    if (req.staffAuthVia === 'internal' || !req.staffUser) {
      return { email: 'internal', staffId: null, position: 'super-admin', internal: true, canEdit: true };
    }
    const me = await this.staffAuth.me(req.staffUser);
    const email = String(req.staffUser.email || '').slice(0, 120);
    const position = String(me.position_code ?? '').trim().toLowerCase().replace(/\s+/g, '');
    return {
      email: email || String(req.staffUser.sub || 'staff'),
      staffId: await this.svc.staffIdByEmail(email),
      position,
      internal: false,
      canEdit: this.staffAuth.hasCap(me.caps, 'crm_board', 'edit'),
    };
  }

  @Get('lead/:leadId')
  async bundle(@Param('leadId', ParseIntPipe) leadId: number, @Req() req: MxReq) {
    return this.svc.bundle(leadId, await this.actor(req));
  }

  @Get('lead/:leadId/summary')
  async summary(@Param('leadId', ParseIntPipe) leadId: number, @Req() req: MxReq) {
    return this.svc.summary(leadId, await this.actor(req));
  }

  @Post('lead/:leadId/activate')
  @HttpCode(HttpStatus.OK)
  async activate(@Param('leadId', ParseIntPipe) leadId: number, @Req() req: MxReq) {
    return this.svc.activate(leadId, await this.actor(req));
  }

  @Post('lead/:leadId/sync-from-plan')
  @HttpCode(HttpStatus.OK)
  async syncFromPlan(@Param('leadId', ParseIntPipe) leadId: number, @Req() req: MxReq) {
    return this.svc.syncFromPlan(leadId, await this.actor(req));
  }

  @Get('lead/:leadId/report.csv')
  async reportCsv(@Param('leadId', ParseIntPipe) leadId: number, @Req() req: MxReq, @Res() res: Response) {
    const out = await this.svc.reportCsv(leadId, await this.actor(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.send(out.csv);
  }

  /* Items 04 / 05 / 07 / 08 */
  @Post('lead/:leadId/items')
  @HttpCode(HttpStatus.CREATED)
  async createItem(@Param('leadId', ParseIntPipe) leadId: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.createItem(leadId, body ?? {}, await this.actor(req));
  }

  @Patch('items/:id')
  async patchItem(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.patchItem(id, body ?? {}, await this.actor(req));
  }

  @Delete('items/:id')
  async deleteItem(@Param('id', ParseIntPipe) id: number, @Req() req: MxReq) {
    return this.svc.deleteItem(id, await this.actor(req));
  }

  /* Tasks */
  @Patch('tasks/:taskId')
  async patchTask(@Param('taskId', ParseIntPipe) taskId: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.patchTask(taskId, body ?? {}, await this.actor(req));
  }

  /* 09 Approval Center */
  @Post('lead/:leadId/submissions')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } }))
  async createSubmission(
    @Param('leadId', ParseIntPipe) leadId: number,
    @Body() body: Record<string, unknown>,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: MxReq,
  ) {
    return this.svc.createSubmission(leadId, body ?? {}, file, await this.actor(req));
  }

  @Post('submissions/:id/review')
  @HttpCode(HttpStatus.OK)
  async review(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.reviewSubmission(id, body ?? {}, await this.actor(req));
  }

  @Get('submissions/:id/file')
  async file(@Param('id', ParseIntPipe) id: number, @Query('download') download: string | undefined, @Res() res: Response) {
    await this.svc.streamSubmissionFile(id, res, download === '1' || download === 'true');
  }

  @Post('lead/:leadId/exceptions')
  @HttpCode(HttpStatus.CREATED)
  async createException(@Param('leadId', ParseIntPipe) leadId: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.createException(leadId, body ?? {}, await this.actor(req));
  }

  @Post('exceptions/:id/decide')
  @HttpCode(HttpStatus.OK)
  async decide(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.decideException(id, body ?? {}, await this.actor(req));
  }

  /* 10 Budget */
  @Post('lead/:leadId/budget-entries')
  @HttpCode(HttpStatus.CREATED)
  async addBudget(@Param('leadId', ParseIntPipe) leadId: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.addBudgetEntry(leadId, body ?? {}, await this.actor(req));
  }

  @Delete('budget-entries/:id')
  async deleteBudget(@Param('id', ParseIntPipe) id: number, @Req() req: MxReq) {
    return this.svc.deleteBudgetEntry(id, await this.actor(req));
  }

  /* 11 KPI */
  @Post('lead/:leadId/kpis')
  @HttpCode(HttpStatus.CREATED)
  async addKpi(@Param('leadId', ParseIntPipe) leadId: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.addKpi(leadId, body ?? {}, await this.actor(req));
  }

  @Patch('kpis/:id')
  async patchKpi(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Req() req: MxReq) {
    return this.svc.patchKpi(id, body ?? {}, await this.actor(req));
  }

  @Delete('kpis/:id')
  async deleteKpi(@Param('id', ParseIntPipe) id: number, @Req() req: MxReq) {
    return this.svc.deleteKpi(id, await this.actor(req));
  }
}
