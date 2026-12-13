import {
  BadRequestException,
  ConflictException,
  Body,
  Logger,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Optional,
  Headers,
  Param,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import {
  StaffAutomationConfigureGuard,
  StaffAutomationViewGuard,
} from '../automation-workflows/guards/staff-automation-workflows.guard';
import { assertAutomationApprover, isAutomationApprover } from './automation-approver.util';
import { assertBudgetWrite, assertPublicHostname } from './budget-write.util';
import { StaffAutomationBudgetReaderGuard } from './guards/staff-automation-budget.guard';
import { SeoLinkRepository } from '../seo-agent/seo-link.repository';
import { AutomationEngineRepository } from './automation-engine.repository';
import { evaluateBudget, BudgetCap, BudgetProvider } from './budget-guard.util';
import { executionIdempotencyKey, workflowInClientScope } from './engine-policy.util';
import { StaffAutomationApproverGuard } from './guards/staff-automation-approver.guard';
import { decryptWebhookSecret, resolveWebhookEncKey } from './webhook-secret.util';
import { verifyWebhookSignature } from './webhook-signature.util';
import { SeoAgentService } from '../seo-agent/seo-agent.service';

type StaffReq = Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt'; rawBody?: Buffer };

@Controller()
export class AutomationEngineController {
  private readonly logger = new Logger(AutomationEngineController.name);

  constructor(
    private readonly repo: AutomationEngineRepository,
    private readonly staffAuth: StaffAuthService,
    private readonly clientScope: StaffClientScopeService,
    private readonly audit: AdminAuditService,
    @Optional() @Inject(SeoAgentService) private readonly reports?: SeoAgentService,
    @Optional() private readonly links?: SeoLinkRepository,
  ) {}

  @Post('api/v1/automation-workflows/:id/run')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationConfigureGuard)
  async runNow(
    @Req() req: StaffReq,
    @Param('id') id: string,
    @Body() body: { entity_type?: string; entity_id?: string; customer_id?: string; project_id?: string },
  ) {
    const workflow = await this.repo.findWorkflow(id);
    if (!workflow) throw new BadRequestException({ error: 'workflow_not_found' });
    if (workflow.status !== 'active') throw new BadRequestException({ error: 'workflow_not_active' });
    const scope = await this.clientScope.resolveForRequest(req);
    const allowed = scope.restricted ? scope.allowedClientIds : undefined;
    if (!workflowInClientScope(workflow, allowed)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const entityType = body.entity_type?.trim() || 'manual';
    const entityId = body.entity_id?.trim() || 'manual';
    const { row, created } = await this.repo.insertExecution({
      workflowId: workflow.id,
      clientId: workflow.client_id,
      customerId: body.customer_id ?? workflow.customer_id,
      projectId: body.project_id ?? workflow.project_id,
      entityType,
      entityId,
      idempotencyKey: executionIdempotencyKey({
        workflowId: workflow.id,
        trigger: 'manual',
        entityType,
        entityId,
        dedupe: new Date().toISOString(),
      }),
      context: { event: 'manual', entity_type: entityType, entity_id: entityId },
    });
    if (row && created) await this.repo.enqueue(row.id, 0);
    return { data: { execution_id: row?.id ?? null, created }, errors: [] };
  }

  @Get('api/v1/automation-executions/:id')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationViewGuard)
  async execution(@Req() req: StaffReq, @Param('id') id: string) {
    const execution = await this.repo.getExecution(id);
    if (!execution) throw new BadRequestException({ error: 'execution_not_found' });
    const scope = await this.clientScope.resolveForRequest(req);
    if (scope.restricted && !workflowInClientScope({ client_id: execution.client_id }, scope.allowedClientIds)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    const steps = await this.repo.listSteps(id);
    return { data: { execution, steps }, errors: [] };
  }

  @Post('api/v1/automation-executions/:id/requeue')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationApproverGuard)
  async requeue(@Param('id') id: string) {
    const execution = await this.repo.getExecution(id);
    if (!execution) throw new BadRequestException({ error: 'execution_not_found' });
    if (execution.status !== 'waiting_budget') throw new BadRequestException({ error: 'not_waiting_budget' });
    if (!this.links) throw new ServiceUnavailableException({ error: 'links_unavailable' });
    const allowed = await this.requeueIfAllowed([id]);
    if (!allowed.includes(id)) throw new BadRequestException({ error: 'budget_still_blocked' });
    await this.repo.enqueue(id, 0);
    return { data: { id, status: 'pending' }, errors: [] };
  }

  @Get('api/v1/automation-approvals')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationViewGuard)
  async approvals(@Query('status') status?: string) {
    const rows = await this.repo.listApprovals(status?.trim() || 'pending');
    return { data: { rows }, errors: [] };
  }

  @Post('api/v1/automation-approvals/:id/approve')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationApproverGuard)
  approve(
    @Req() req: StaffReq,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    return this.decide(req, id, 'approved', body.note ?? null);
  }

  @Post('api/v1/automation-approvals/:id/reject')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationApproverGuard)
  reject(
    @Req() req: StaffReq,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    if (!body.note?.trim()) throw new BadRequestException({ error: 'reject_note_required' });
    return this.decide(req, id, 'rejected', body.note.trim());
  }

  @Get('api/v1/automation-budget')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationBudgetReaderGuard)
  async budget(@Req() req: StaffReq) {
    await this.assertBudgetReader(req);
    const caps = await this.repo.listCaps();
    const spend = await this.repo.spend('global', null, 'all');
    const hosts = await this.repo.allowlistHosts();
    const approvalTtlHours = await this.repo.approvalTtlHours();
    return { data: { caps, spend, hosts, approval_ttl_hours: approvalTtlHours, can_edit: await this.canEditBudget(req) }, errors: [] };
  }

  @Put('api/v1/automation-budget')
  @UseGuards(StaffOrInternalKeyGuard, StaffAutomationBudgetReaderGuard)
  async saveBudget(
    @Req() req: StaffReq,
    @Body() body: {
      caps?: Array<{
        scope: 'global' | 'customer' | 'project';
        scope_id?: string | null;
        provider: string;
        daily_cap_usd?: number | null;
        monthly_cap_usd?: number | null;
        active?: boolean;
      }>;
      hosts?: string[];
      approval_ttl_hours?: number;
    },
  ) {
    const actor = await this.assertBudgetEditor(req);
    assertBudgetWrite(body);
    const before = await this.repo.listCaps();
    await this.repo.applyBudgetChange({
      caps: (body.caps ?? []).map((cap) => ({
        scope: cap.scope,
        scopeId: cap.scope === 'global' ? '' : String(cap.scope_id ?? '').trim(),
        provider: cap.provider,
        dailyCapUsd: cap.daily_cap_usd ?? null,
        monthlyCapUsd: cap.monthly_cap_usd ?? null,
        active: cap.active !== false,
      })),
      hosts: body.hosts ? body.hosts.map((host) => assertPublicHostname(host)) : null,
      ttlHours: body.approval_ttl_hours ?? null,
      actor,
    });
    const released = this.links ? await this.requeueIfAllowed() : [];
    for (const executionId of released) await this.repo.enqueue(executionId, 0);
    await this.audit.logChange({
      event_type: 'automation_budget_updated',
      actor_email: actor,
      category: 'config',
      severity: 'info',
      subject_label: 'automation budget',
      subject_id: 'automation_budget_caps',
      action: 'update',
      summary: 'Updated automation cost caps',
      diff_json: { before, caps: body.caps ?? [], hosts: body.hosts ?? null },
    });
    return this.budget(req);
  }

  @Post('api/v1/automation-hooks/:workflowId')
  async hook(
    @Param('workflowId') workflowId: string,
    @Req() req: StaffReq,
    @Headers('x-automation-timestamp') timestamp?: string,
    @Headers('x-automation-signature') signature?: string,
  ) {
    const workflow = await this.repo.findWorkflow(workflowId);
    if (!workflow || workflow.status !== 'active' || workflow.trigger_type !== 'webhook') {
      throw new ForbiddenException({ error: 'webhook_rejected' });
    }
    const key = resolveWebhookEncKey(process.env);
    if (!key.ok) {
      throw new ServiceUnavailableException({ error: 'webhook_trigger_disabled', message: key.error });
    }
    if (!workflow.webhook_secret_enc || !timestamp || !signature || !req.rawBody) {
      throw new UnauthorizedException({ error: 'webhook_rejected' });
    }
    const secret = decryptWebhookSecret(workflow.webhook_secret_enc, key.key);
    const verified = verifyWebhookSignature({
      secret,
      timestamp,
      rawBody: req.rawBody,
      signatureHex: signature,
    });
    if (!verified.ok) throw new UnauthorizedException({ error: 'webhook_rejected', reason: verified.reason });
    const { row, created } = await this.repo.insertExecution({
      workflowId: workflow.id,
      clientId: workflow.client_id,
      customerId: workflow.customer_id,
      projectId: workflow.project_id,
      entityType: 'webhook',
      entityId: timestamp,
      idempotencyKey: executionIdempotencyKey({
        workflowId: workflow.id,
        trigger: 'webhook',
        entityType: 'webhook',
        entityId: timestamp,
      }),
      context: { event: 'webhook' },
    });
    if (row && created) await this.repo.enqueue(row.id, 0);
    return { data: { accepted: true, created }, errors: [] };
  }

  private async decide(req: StaffReq, id: string, status: 'approved' | 'rejected', note: string | null) {
    const approval = await this.repo.getApproval(id);
    if (!approval) throw new BadRequestException({ error: 'approval_not_found' });
    if (approval.status !== 'pending') throw new BadRequestException({ error: 'approval_not_pending' });
    const me = await this.staffAuth.me(req.staffUser as StaffJwtPayload);
    assertAutomationApprover(me.position_code);
    try {
      if (!this.links) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      const linked = await this.links.decideLinked({ approvalId: id, decision: status, note, actor: me.email });
      if (linked.status === 'expired') throw new ConflictException({ error: 'item_expired' });
      if (linked.resumed && linked.executionId) await this.noteEnqueue(await this.repo.enqueue(linked.executionId, 0), linked.executionId);
      if (linked.status === 'approved') await this.reports?.notifyApprovedReportById(linked.itemId, me.id);
      return { data: { id, status: linked.status, site_mutated: false }, errors: [] };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'item_not_found') throw err;
    }
    await this.repo.decideApproval(id, status, me.email, note);
    const mirrored = await this.repo.mirrorSeoItemDecision(id, status, me.email, note);
    if (status === 'approved' && mirrored?.proposal_type === 'report') {
      await this.reports?.notifyApprovedReport(mirrored, me.id);
    }
    if (status === 'approved') await this.noteEnqueue(await this.repo.enqueue(String(approval.execution_id), 0), String(approval.execution_id));
    else {
      await this.repo.markExecution(String(approval.execution_id), {
        status: 'cancelled',
        error: 'approval_rejected',
        ended: true,
      });
    }
    return { data: { id, status, site_mutated: false }, errors: [] };
  }

  private noteEnqueue(result: { queued: boolean; reason?: string }, executionId: string): void {
    if (!result.queued) this.logger.warn(`enqueue skipped for ${executionId}: ${result.reason || 'not_queued'}`);
  }

  private async requeueIfAllowed(onlyIds?: string[]): Promise<string[]> {
    if (!this.links) return [];
    const waiting = (await this.links.listWaitingBudget()).filter((row) => !onlyIds || onlyIds.includes(row.id));
    const caps = (await this.repo.listCaps()).map((row) => ({
      scope: String(row.scope) as BudgetCap['scope'],
      scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
      provider: String(row.provider) as BudgetProvider,
      dailyCapUsd: row.daily_cap_usd == null ? null : Number(row.daily_cap_usd),
      monthlyCapUsd: row.monthly_cap_usd == null ? null : Number(row.monthly_cap_usd),
      active: row.active !== false,
    }));
    const released: string[] = [];
    for (const row of waiting) {
      const spend = {
        global: await this.repo.spend('global', null, row.provider),
        customer: row.customerId ? await this.repo.spend('customer', row.customerId, row.provider) : null,
        project: row.projectId ? await this.repo.spend('project', row.projectId, row.provider) : null,
      };
      const decision = evaluateBudget({ provider: row.provider as BudgetProvider, costUsd: row.costUsd, customerId: row.customerId, projectId: row.projectId, caps, spend });
      if (!decision.allow) continue;
      await this.links.markRequeued(row.id);
      released.push(row.id);
    }
    return released;
  }

  private async assertBudgetReader(req: StaffReq): Promise<void> {
    if (req.staffAuthVia === 'internal') return;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    const me = await this.staffAuth.me(req.staffUser);
    const superAdmin = this.staffAuth.isSuperAdminPosition(me.position_code);
    if (!isAutomationApprover(me.position_code) && !superAdmin) {
      throw new ForbiddenException({ error: 'budget_view_denied' });
    }
  }

  private async canEditBudget(req: StaffReq): Promise<boolean> {
    if (!req.staffUser || req.staffAuthVia === 'internal') return false;
    const me = await this.staffAuth.me(req.staffUser);
    return isAutomationApprover(me.position_code);
  }

  private async assertBudgetEditor(req: StaffReq): Promise<string> {
    if (!req.staffUser || req.staffAuthVia === 'internal') {
      throw new ForbiddenException({ error: 'budget_edit_denied' });
    }
    const me = await this.staffAuth.me(req.staffUser);
    assertAutomationApprover(me.position_code, 'budget_edit_denied');
    return me.email;
  }
}
