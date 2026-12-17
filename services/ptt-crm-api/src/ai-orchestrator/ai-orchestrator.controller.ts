import {
  Body,
  Delete,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { canActAsFinalReviewer } from './ai-approval-policy.util';
import { AiOrchestratorService } from './ai-orchestrator.service';
import {
  AI_BADGE_LABEL_VI,
  AI_MODE_LABEL_VI,
  AI_MODES,
  AI_STAGE_LABEL_VI,
  AI_STAGES,
  AI_STEP_KEYS,
  AI_STEP_LABEL_VI,
} from './ai-orchestrator.types';
import {
  AI_PROVIDER_LABEL_VI,
  AI_PROVIDERS,
  GEMINI_MODEL_CHOICES,
  OPENAI_MODEL_CHOICES,
} from './ai-provider.util';

/** Position codes allowed to hand a lead already with AM over to the AI ("Giao AI làm tiếp"). */
const AM_CONTINUE_POSITIONS = new Set(['am', 'acm', 'am-lead', 'am_lead', 'amlead', 'account-manager', 'ceo', 'admin', 'super-admin', 'superadmin']);

type StaffReq = Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' };

@Controller('api/v1/ai-orchestrator')
@UseGuards(StaffOrInternalKeyGuard)
export class AiOrchestratorController {
  constructor(
    private readonly service: AiOrchestratorService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private actor(req: StaffReq): string {
    return String(req.staffUser?.email ?? req.headers['x-ptt-actor'] ?? 'staff');
  }

  private async position(req: StaffReq): Promise<{ superAdmin: boolean; code: string }> {
    if (req.staffAuthVia === 'internal') return { superAdmin: true, code: 'internal' };
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    const superAdmin = await this.staffAuth.isSuperAdminUser(req.staffUser);
    const me = await this.staffAuth.me(req.staffUser);
    return { superAdmin, code: String(me.position_code ?? '').trim().toLowerCase().replace(/\s+/g, '') };
  }

  private async isCeo(req: StaffReq): Promise<boolean> {
    const p = await this.position(req);
    return p.superAdmin || p.code === 'ceo';
  }

  @Get('meta')
  meta() {
    return {
      modes: AI_MODES.map((m) => ({ key: m, label: AI_MODE_LABEL_VI[m] })),
      stages: AI_STAGES.map((s) => ({ key: s, label: AI_STAGE_LABEL_VI[s] })),
      steps: AI_STEP_KEYS.map((s) => ({ key: s, label: AI_STEP_LABEL_VI[s] })),
      badges: AI_BADGE_LABEL_VI,
      providers: AI_PROVIDERS.map((p) => ({ key: p, label: AI_PROVIDER_LABEL_VI[p] })),
      model_choices: { openai: OPENAI_MODEL_CHOICES, gemini: GEMINI_MODEL_CHOICES },
    };
  }

  @Get('settings')
  getSettings() {
    return this.service.getSettingsView();
  }

  @Put('settings/gemini-key')
  @UseGuards(StaffContractCeoApproveGuard)
  setGeminiKey(@Req() req: StaffReq, @Body() body: Record<string, unknown>) {
    return this.service.setGeminiKey(body ?? {}, this.actor(req));
  }

  @Delete('settings/gemini-key')
  @UseGuards(StaffContractCeoApproveGuard)
  removeGeminiKey(@Req() req: StaffReq) {
    return this.service.removeGeminiKey(this.actor(req));
  }

  @Put('settings/custom-key')
  @UseGuards(StaffContractCeoApproveGuard)
  setCustomKey(@Req() req: StaffReq, @Body() body: Record<string, unknown>) {
    return this.service.setCustomKey(body ?? {}, this.actor(req));
  }

  @Delete('settings/custom-key')
  @UseGuards(StaffContractCeoApproveGuard)
  removeCustomKey(@Req() req: StaffReq) {
    return this.service.removeCustomKey(this.actor(req));
  }

  @Post('settings/test-key')
  @UseGuards(StaffContractCeoApproveGuard)
  testKey(@Body() body: { provider?: string }) {
    return this.service.testProviderKey(body?.provider);
  }

  @Put('settings')
  @UseGuards(StaffContractCeoApproveGuard)
  async saveSettings(@Req() req: StaffReq, @Body() body: Record<string, unknown>) {
    await this.service.saveSettings(body ?? {}, this.actor(req));
    return this.service.getSettingsView();
  }

  @Get('leads/:leadId')
  dealState(@Param('leadId', ParseIntPipe) leadId: number) {
    return this.service.getDealState(leadId);
  }

  @Put('leads/:leadId/override')
  async saveOverride(@Req() req: StaffReq, @Param('leadId', ParseIntPipe) leadId: number, @Body() body: Record<string, unknown>) {
    const ceo = await this.isCeo(req);
    return this.service.saveDealOverride(leadId, body ?? {}, this.actor(req), ceo);
  }

  @Post('leads/:leadId/start')
  async start(@Req() req: StaffReq, @Param('leadId', ParseIntPipe) leadId: number) {
    const run = await this.service.startRun(leadId, this.actor(req), { trigger: 'manual_start' });
    return this.service.getRunDetail(run.id);
  }

  /** Sales brief submit buttons ("Giao AI" / "Giao AM") and AM "Giao AI làm tiếp". */
  @Post('leads/:leadId/from-sales-brief')
  async fromSalesBrief(
    @Req() req: StaffReq,
    @Param('leadId', ParseIntPipe) leadId: number,
    @Body() body: { via?: string; continue_ai?: boolean | null },
  ) {
    const via = String(body?.via ?? 'ai');
    if (via === 'am_continue') {
      const p = await this.position(req);
      const allowed = p.superAdmin || AM_CONTINUE_POSITIONS.has(p.code);
      if (!allowed) {
        throw new ForbiddenException({ error: 'forbidden', message: 'Chỉ AM, AM Lead, CEO/Admin được bấm "Giao AI làm tiếp".' });
      }
    }
    const result = await this.service.fromSalesBrief(leadId, body ?? {}, this.actor(req));
    const state = await this.service.getDealState(leadId);
    return { ...result, state };
  }

  @Get('runs')
  listRuns(@Query('status') status?: string, @Query('limit') limit?: string) {
    const statuses = status ? status.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    return this.service.listRuns(statuses, limit ? Number(limit) : undefined);
  }

  @Get('runs/:id')
  runDetail(@Param('id', ParseIntPipe) id: number) {
    return this.service.getRunDetail(id);
  }

  @Post('runs/:id/resume')
  resume(@Req() req: StaffReq, @Param('id', ParseIntPipe) id: number, @Body() body: { note?: string }) {
    return this.service.resume(id, this.actor(req), body?.note);
  }

  @Post('runs/:id/retry')
  retry(@Req() req: StaffReq, @Param('id', ParseIntPipe) id: number, @Body() body: { from_step?: string }) {
    return this.service.retry(id, this.actor(req), body?.from_step);
  }

  @Post('runs/:id/cancel')
  async cancel(@Req() req: StaffReq, @Param('id', ParseIntPipe) id: number, @Body() body: { reason?: string }) {
    return this.service.cancel(id, this.actor(req), body?.reason);
  }

  @Post('runs/:id/ceo-decision')
  @UseGuards(StaffContractCeoApproveGuard)
  ceoDecision(@Req() req: StaffReq, @Param('id', ParseIntPipe) id: number, @Body() body: { decision?: string; notes?: string }) {
    return this.service.ceoDecision(id, String(body?.decision ?? ''), this.actor(req), body?.notes);
  }

  @Post('runs/:id/final-decision')
  async finalDecision(@Req() req: StaffReq, @Param('id', ParseIntPipe) id: number, @Body() body: { decision?: string; notes?: string }) {
    const settings = await this.service.getSettings();
    const p = await this.position(req);
    if (!canActAsFinalReviewer(p.code, p.superAdmin, settings.final_reviewer_positions)) {
      throw new ForbiddenException({ error: 'final_reviewer_only', message: 'Chỉ CEO hoặc Leader được duyệt cuối.' });
    }
    return this.service.finalDecision(id, String(body?.decision ?? ''), this.actor(req), body?.notes);
  }
}
