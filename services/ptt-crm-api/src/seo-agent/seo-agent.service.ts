import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { isRecordUuid } from './seo-client-ref';
import { decideAgentItem, approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { buildSeoExport, buildImportTemplate, parseSeoWorkbook, SeoImportBundle } from './seo-excel';
import { GEO_PROMPT_CATALOG } from './data/geo-prompts.catalog';
import { renderWeeklyReportPdf, renderWeeklyReportPptx } from './seo-report-file';
import { buildWeeklyReport } from './seo-report.util';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoResultsRepository } from './seo-results.repository';
import { findSeoTemplate, instantiateSeoTemplate, SEO_TEMPLATES } from './seo-templates';
import { BudgetCap, BudgetProvider, BudgetScope } from '../automation-engine/budget-guard.util';
import { decideTestRun, requireOnboardingProject, workerEnabledFromEnv } from './seo-onboarding.util';

function missingTable(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === '42P01' || code === '42703';
}

@Injectable()
export class SeoAgentService {
  private readonly logger = new Logger(SeoAgentService.name);

  constructor(
    private readonly repo: SeoAgentRepository,
    private readonly results?: SeoResultsRepository,
    private readonly links?: SeoLinkRepository,
    private readonly engine?: AutomationEngineRepository,
  ) {}

  private unavailable(err: unknown): never {
    if (missingTable(err)) {
      throw new ServiceUnavailableException({ error: 'seo_agent_not_ready', message: 'Apply deploy/sql/seo-agent.sql and deploy/sql/seo-agent-batch2.sql' });
    }
    throw err;
  }

  templates() {
    return SEO_TEMPLATES.map((template) => ({
      code: template.code,
      name: template.name,
      group: template.group,
      summary: template.summary,
      cron: template.cron,
      trigger_type: template.triggerType,
      status: 'draft' as const,
    }));
  }

  promptCatalog(industry?: string) {
    const rows = industry
      ? GEO_PROMPT_CATALOG.filter((row) => row.industry === industry)
      : GEO_PROMPT_CATALOG;
    return rows;
  }

  async listItems(scope: ClientScope, query: Record<string, string | undefined>) {
    try {
      const ids = scope.restricted ? scope.allowedClientIds : null;
      // project_id is the UUID spend scope. seo_project_id is the seo_aeo.seo_projects SERIAL the UI picker sends.
      if (query.project_id && !isRecordUuid(query.project_id)) throw new BadRequestException({ error: 'invalid_uuid', field: 'project_id' });
      if (query.seo_project_id && !/^[1-9]\d*$/.test(query.seo_project_id)) throw new BadRequestException({ error: 'invalid_seo_project_id' });
      if (query.customer_id && !/^\d+$/.test(query.customer_id)) throw new BadRequestException({ error: 'invalid_customer_id' });
      if (!this.links) {
        await this.repo.expireDue(ids);
        const rows = await this.repo.listItems(ids, query.status || null);
        const counts = await this.repo.itemCounts(ids);
        return { rows, counts, total: rows.length, limit: 25, offset: 0 };
      }
      await this.links.expireTogether({ notify: false });
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit)) || 25));
      const offset = Math.max(0, Math.trunc(Number(query.offset)) || 0);
      const listed = await this.links.listItems({
        clientIds: ids,
        tab: query.tab || null,
        kind: query.kind || null,
        status: query.status || null,
        siteId: query.site_id || null,
        customerId: query.customer_id || null,
        projectId: query.project_id || null,
        seoProjectId: query.seo_project_id || null,
        proposalType: query.proposal_type || null,
        severityGroup: query.severity_group || null,
        from: query.from || null,
        to: query.to || null,
        q: query.q || null,
        sort: query.sort || null,
        limit,
        offset,
      });
      const counts = await this.repo.itemCounts(ids);
      return { rows: listed.rows, counts, total: listed.total, limit, offset };
    } catch (err) { this.unavailable(err); }
  }

  async itemCounts(scope: ClientScope, query: Record<string, string | undefined> = {}) {
    if (query.project_id && !isRecordUuid(query.project_id)) throw new BadRequestException({ error: 'invalid_uuid', field: 'project_id' });
    if (query.site_id && !isRecordUuid(query.site_id)) throw new BadRequestException({ error: 'invalid_uuid', field: 'site_id' });
    if (query.seo_project_id && !/^[1-9]\d*$/.test(query.seo_project_id)) throw new BadRequestException({ error: 'invalid_seo_project_id' });
    if (query.customer_id && !/^\d+$/.test(query.customer_id)) throw new BadRequestException({ error: 'invalid_customer_id' });
    if (!this.links) return { pending: { total: 0, by_type: {} }, expiring_soon: { count: 0 }, critical_7d: { count: 0, warning_count: 0 }, decided_month: { approved: 0, rejected: 0, expired: 0 }, tabs: { pending: 0, alerts: 0, reports: 0, done: 0 } };
    await this.links.expireTogether({ notify: false });
    return this.links.itemCounts(scope.restricted ? scope.allowedClientIds : null, {
      siteId: query.site_id || null,
      customerId: query.customer_id || null,
      projectId: query.project_id || null,
      seoProjectId: query.seo_project_id || null,
    });
  }

  async itemEvents(id: string, scope: ClientScope) {
    await this.getItem(id, scope);
    if (!this.links) return [];
    return this.links.listEvents(id);
  }

  async itemLinks(id: string, scope: ClientScope, query: { limit?: string; offset?: string; q?: string }) {
    await this.getItem(id, scope);
    if (!this.links) return { rows: [], total: 0, selectedTotal: 0, targetPages: 0, limit: 25, offset: 0 };
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit)) || 25));
    const offset = Math.max(0, Math.trunc(Number(query.offset)) || 0);
    const listed = await this.links.listLinks(id, limit, offset, query.q || '');
    return { ...listed, limit, offset };
  }

  async getItem(id: string, scope: ClientScope) {
    if (!isRecordUuid(id)) throw new BadRequestException({ error: 'invalid_uuid', field: 'id' });
    try {
      const item = await this.repo.getItem(id);
      if (!item) throw new NotFoundException({ error: 'item_not_found' });
      if (!assertClientAllowed(item.client_id, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
      return item;
    } catch (err) { this.unavailable(err); }
  }

  async decide(id: string, scope: ClientScope, positionCode: string | null, decision: 'approved' | 'rejected', note: string | null, actor: string, selection?: { selectedIds?: string[]; excludedIds?: string[] }) {
    const item = await this.getItem(id, scope);
    if (!item) throw new NotFoundException({ error: 'item_not_found' });
    if (item.kind === 'alert') throw new BadRequestException({ error: 'alert_not_decided' });
    const result = decideAgentItem({
      positionCode,
      status: item.status,
      expiresAt: item.expires_at ? new Date(item.expires_at) : new Date(Date.now() + 3600_000),
      now: new Date(),
      decision,
      note,
    });
    if (!result.ok) {
      if (result.nextStatus === 'expired' && result.error === 'item_expired') {
        if (this.links) await this.links.expireTogether({ notify: false, itemId: id });
        else await this.repo.decideItem(id, 'expired', actor, 'ttl');
      }
      if (result.httpStatus === 403) throw new ForbiddenException({ error: result.error });
      if (result.httpStatus === 400) throw new BadRequestException({ error: result.error });
      throw new ConflictException({ error: result.error });
    }
    if (!this.links) {
      await this.repo.decideItem(id, result.nextStatus === 'rejected' ? 'rejected' : 'approved', actor, note);
      return { id, status: result.nextStatus, site_mutated: result.siteMutated, item };
    }
    try {
      const linked = await this.links.decideLinked({
        itemId: id,
        decision: result.nextStatus === 'rejected' ? 'rejected' : 'approved',
        note,
        actor,
        selectedIds: selection?.selectedIds,
        excludedIds: selection?.excludedIds,
      });
      if (linked.status === 'expired') throw new ConflictException({ error: 'item_expired' });
      if (linked.resumed && linked.executionId && this.engine) {
        const queued = await this.engine.enqueue(linked.executionId, 0);
        if (!queued.queued) this.logger.warn(`enqueue skipped for ${linked.executionId}: ${queued.reason || 'not_queued'}`);
      }
      return { id: linked.itemId, status: linked.status, site_mutated: false as const, item: await this.getItem(id, scope) };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'link_selection_empty' || code === 'link_selection_conflict') throw new BadRequestException({ error: code });
      throw err;
    }
  }

  async previewImport(buffer: Buffer) {
    const parsed = await parseSeoWorkbook(buffer);
    return parsed;
  }

  async commitImport(buffer: Buffer, scope: ClientScope, actor: string | null) {
    const parsed = await parseSeoWorkbook(buffer);
    if (parsed.errors.length || !parsed.bundle) {
      throw new BadRequestException({ error: 'import_invalid', errors: parsed.errors });
    }
    return this.saveBundle(parsed.bundle, scope, actor);
  }

  async onboard(bundle: SeoImportBundle, scope: ClientScope, actor: string | null, positionCode: string | null) {
    const caps = this.dailyCaps(positionCode, bundle.aiDailyCapUsd, bundle.dataforseoDailyCapUsd);
    return this.saveBundle(bundle, scope, actor, caps);
  }

  async searchClients(query: string, scope: ClientScope) {
    return this.repo.searchClients(query, scope.restricted ? scope.allowedClientIds : null);
  }

  /**
   * Unrestricted staff, and staff who may onboard (SEO settings configure/edit), search every customer.
   * A restricted approver does not skip the client scope. Other scoped staff only see customers
   * already linked through a site.
   */
  async searchCustomers(query: string, scope: ClientScope, canOnboard: boolean) {
    try {
      if (!scope.restricted || canOnboard) return await this.repo.searchCustomers(query, null);
      return await this.repo.searchCustomers(query, scope.allowedClientIds);
    } catch (err) { this.unavailable(err); }
  }

  async customerProjects(customerId: string, scope: ClientScope, canOnboard = false) {
    if (!/^[1-9]\d*$/.test(customerId)) throw new BadRequestException({ error: 'invalid_customer_id' });
    await this.assertCustomerVisible(customerId, scope, canOnboard);
    try { return await this.repo.listCustomerProjects(customerId); }
    catch (err) { this.unavailable(err); }
  }

  async createCustomerProject(customerId: string, name: string, scope: ClientScope, canOnboard = false) {
    if (!/^[1-9]\d*$/.test(customerId)) throw new BadRequestException({ error: 'invalid_customer_id' });
    const projectName = name.trim();
    if (!projectName) throw new BadRequestException({ error: 'project_name_required' });
    await this.assertCustomerVisible(customerId, scope, canOnboard);
    try { return await this.repo.insertCustomerProject(customerId, projectName); }
    catch (err) { this.unavailable(err); }
  }

  async budgetPreview() {
    try {
      const rows = await this.repo.listBudgetCaps();
      const daily = (provider: string) => {
        const row = rows.find((item) => item.scope === 'global' && (item.scope_id == null || item.scope_id === '') && item.provider === provider && item.active !== false);
        if (row?.daily_cap_usd == null || row.daily_cap_usd === '') return null;
        const amount = Number(row.daily_cap_usd);
        return Number.isFinite(amount) ? amount : null;
      };
      return { ai_daily_cap_usd: daily('all'), dataforseo_daily_cap_usd: daily('dataforseo') };
    } catch (err) { this.unavailable(err); }
  }

  private async assertCustomerVisible(customerId: string, scope: ClientScope, canOnboard = false) {
    if (!scope.restricted || canOnboard) return;
    const rows = await this.repo.searchCustomers(customerId, scope.allowedClientIds);
    if (!rows.some((row) => row.id === customerId)) throw new ForbiddenException({ error: 'client_scope_denied' });
  }

  private dailyCaps(positionCode: string | null, ai: number | null | undefined, dataforseo: number | null | undefined): Array<{ provider: string; dailyCapUsd: number }> {
    const writes: Array<{ provider: string; dailyCapUsd: number }> = [];
    if (ai != null) writes.push({ provider: 'all', dailyCapUsd: this.capNumber(ai, 'ai_daily_cap_usd') });
    if (dataforseo != null) writes.push({ provider: 'dataforseo', dailyCapUsd: this.capNumber(dataforseo, 'dataforseo_daily_cap_usd') });
    if (!writes.length) return [];
    if (!isAutomationApprover(positionCode)) {
      throw new ForbiddenException({ error: 'approver_required', message: 'Chỉ CEO hoặc Marketing Leader được sửa trần.' });
    }
    return writes;
  }

  private capNumber(value: number, field: string): number {
    if (!Number.isFinite(value) || value < 0) throw new BadRequestException({ error: 'invalid_cap', field });
    return value;
  }

  private async requireSite(siteId: string, scope: ClientScope) {
    if (!isRecordUuid(siteId)) throw new BadRequestException({ error: 'invalid_uuid', field: 'site_id' });
    const site = await this.repo.getSite(siteId);
    if (!site) throw new NotFoundException({ error: 'site_not_found' });
    const clientId = site.client_id ? String(site.client_id) : null;
    if (!assertClientAllowed(clientId, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    return site;
  }

  async listPrompts(siteId: string, scope: ClientScope) {
    try {
      await this.requireSite(siteId, scope);
      return await this.repo.listPrompts(siteId);
    } catch (err) { this.unavailable(err); }
  }

  async savePrompt(siteId: string, scope: ClientScope, input: { promptText: string; industry: string | null; intent: string | null; priority: number }) {
    const promptText = input.promptText.trim();
    if (!promptText) throw new BadRequestException({ error: 'prompt_text_required' });
    try {
      await this.requireSite(siteId, scope);
      const id = await this.repo.insertPrompt(siteId, { ...input, promptText, priority: input.priority || 2 });
      return { id };
    } catch (err) { this.unavailable(err); }
  }

  async editPrompt(siteId: string, promptId: string, scope: ClientScope, input: { promptText: string; industry: string | null; intent: string | null; priority: number }) {
    if (!isRecordUuid(promptId)) throw new BadRequestException({ error: 'invalid_uuid', field: 'prompt_id' });
    const promptText = input.promptText.trim();
    if (!promptText) throw new BadRequestException({ error: 'prompt_text_required' });
    try {
      await this.requireSite(siteId, scope);
      const updated = await this.repo.updatePrompt(siteId, promptId, { ...input, promptText });
      if (!updated) throw new NotFoundException({ error: 'prompt_not_found' });
      return { id: promptId };
    } catch (err) { this.unavailable(err); }
  }

  async removePrompt(siteId: string, promptId: string, scope: ClientScope) {
    if (!isRecordUuid(promptId)) throw new BadRequestException({ error: 'invalid_uuid', field: 'prompt_id' });
    try {
      await this.requireSite(siteId, scope);
      const removed = await this.repo.deletePrompt(siteId, promptId);
      if (!removed) throw new NotFoundException({ error: 'prompt_not_found' });
      return { id: promptId, deleted: true };
    } catch (err) { this.unavailable(err); }
  }

  async listTestRuns(siteId: string, scope: ClientScope) {
    try {
      await this.requireSite(siteId, scope);
      return await this.repo.listTestRuns(siteId);
    } catch (err) { this.unavailable(err); }
  }

  /** One dry-run. No outbound HTTP. A disabled worker is recorded, not queued. */
  async testRun(siteId: string, workflowCode: string, scope: ClientScope, actor: string | null) {
    const template = findSeoTemplate(workflowCode);
    if (!template) throw new NotFoundException({ error: 'template_not_found', code: workflowCode });
    try {
      const site = await this.requireSite(siteId, scope);
      const nodes = template.nodes.map((node) => ({
        provider: typeof node.config.provider === 'string' ? String(node.config.provider) : null,
        costUsd: Number(node.config.estimated_cost_usd ?? 0) || 0,
      }));
      const caps = (await this.repo.listBudgetCaps()).map(mapBudgetCap);
      const decision = decideTestRun({
        workerEnabled: workerEnabledFromEnv(process.env),
        customerId: site.customer_id ? String(site.customer_id) : null,
        caps,
        nodes,
      });
      const result = {
        eligible: decision.status === 'dry_run',
        workflow_code: template.code,
        site_id: siteId,
        nodes: decision.nodes,
      };
      const id = await this.repo.insertTestRun({
        siteId,
        workflowCode: template.code,
        status: decision.status,
        message: decision.message,
        result,
        actor,
      });
      return { id, site_id: siteId, workflow_code: template.code, status: decision.status, message: decision.message, result };
    } catch (err) { this.unavailable(err); }
  }

  private async saveBundle(bundle: SeoImportBundle, scope: ClientScope, actor: string | null, caps: Array<{ provider: string; dailyCapUsd: number }> = []) {
    const required = requireOnboardingProject(bundle);
    const clientId = await this.repo.resolveExistingClient(bundle.clientId);
    if (!assertClientAllowed(clientId, scope)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    const stamped = { ...bundle, clientId, projectName: required.projectName, seoProjectId: required.seoProjectId };
    if (stamped.projectId && !isRecordUuid(stamped.projectId)) {
      throw new BadRequestException({ error: 'invalid_project_id' });
    }
    const source = bundle.instantiateWorkflows === false ? [] : bundle.workflows;
    const workflows = source.map((code) => {
      const template = findSeoTemplate(code);
      if (!template) throw new BadRequestException({ error: 'unknown_template', code });
      return instantiateSeoTemplate(template, {
        customerId: stamped.customerId,
        customerName: stamped.customerName,
        projectId: bundle.projectId,
        clientId: stamped.clientId,
        siteId: null,
        requestedStatus: 'active',
        maxUrls: 500,
      });
    });
    if (workflows.some((workflow) => workflow.status !== 'draft' || workflow.activates)) {
      throw new ConflictException({ error: 'template_must_stay_draft' });
    }
    try {
      const saved = await this.repo.saveOnboarding(stamped, workflows, actor, caps);
      return { ...saved, status: 'draft' as const, site_mutated: false };
    } catch (err) { this.unavailable(err); }
  }

  async instantiate(code: string, input: { customerId: string; projectId: string | null; clientId: string | null; siteId: string | null }, scope: ClientScope, actor: string | null) {
    const template = findSeoTemplate(code);
    if (!template) throw new NotFoundException({ error: 'template_not_found', code });
    const clientId = await this.repo.resolveExistingClient(input.clientId);
    if (!assertClientAllowed(clientId, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    let maxUrls = 500;
    if (input.siteId && isRecordUuid(input.siteId)) {
      const site = await this.repo.getSite(input.siteId);
      if (site?.max_urls != null) maxUrls = Number(site.max_urls) || 500;
    }
    const workflow = instantiateSeoTemplate(template, { ...input, clientId, requestedStatus: 'active', maxUrls });
    if (workflow.status !== 'draft') throw new ConflictException({ error: 'template_must_stay_draft' });
    try {
      const id = await this.repo.insertDraftWorkflow(workflow, input.customerId, input.projectId, clientId, actor);
      return { id, status: 'draft' as const, activates: false as const };
    } catch (err) { this.unavailable(err); }
  }

  async exportWorkbook(scope: ClientScope, customerName: string) {
    const data = await this.listItems(scope, {});
    const rows = (data?.rows ?? []) as Array<Record<string, unknown>>;
    const text = (value: unknown) => value == null ? '' : String(value);
    const proposals = rows.filter((row) => row.proposal_type !== 'alert' && row.proposal_type !== 'report').map((row) => ({
      client_id: text(row.client_id),
      khach_hang: customerName,
      du_an: text(row.domain),
      external_ref: text(row.external_ref || row.id),
      workflow: text(row.workflow_code),
      loai: text(row.proposal_type),
      site: text(row.domain),
      tieu_de: text(row.title),
      muc_do: text(row.severity),
      trang_thai: text(row.status),
      tao_luc: text(row.created_at),
      het_han: text(row.expires_at),
    }));
    const alerts = rows.filter((row) => row.severity === 'critical' || row.proposal_type === 'alert').map((row) => ({
      client_id: text(row.client_id),
      khach_hang: customerName,
      du_an: text(row.domain),
      external_ref: text(row.external_ref || row.id),
      workflow: text(row.workflow_code),
      site: text(row.domain),
      noi_dung: text(row.title),
      muc_do: text(row.severity),
      trang_thai: text(row.status),
      tao_luc: text(row.created_at),
    }));
    let prompts: Array<Record<string, string>> = [];
    try {
      const rows = await this.repo.listGeoPrompts(scope.restricted ? scope.allowedClientIds : null);
      prompts = rows.map((row) => ({
        industry: String(row.industry ?? ''),
        intent: String(row.intent ?? ''),
        prompt_text: String(row.prompt_text ?? ''),
        priority: String(row.priority ?? ''),
      }));
    } catch (err) {
      if (!missingTable(err)) throw err;
    }
    return buildSeoExport({
      customerName,
      period: new Date().toISOString().slice(0, 10),
      proposals,
      alerts,
      prompts,
      ranks: [],
      clusters: [],
      links: rows.filter((row) => row.proposal_type === 'internal_links').flatMap((row) => {
        const payload = (row.payload_json ?? row.payload ?? {}) as Record<string, unknown>;
        const suggestions = (payload.suggestions as Array<Record<string, unknown>>) || [];
        return suggestions.map((item) => ({
          'trang_mo_coi (dich)': String(item.orphanUrl ?? ''),
          trang_nguon_de_xuat: String(item.sourceUrl ?? ''),
          anchor_text: String(item.anchorText ?? ''),
          do_lien_quan: String(item.similarity ?? ''),
          trang_thai: text(row.status),
        }));
      }),
      history: [],
    });
  }

  async templateWorkbook() {
    return buildImportTemplate();
  }

  async listKeywords(siteId: string, scope: ClientScope) {
    try {
      await this.requireSite(siteId, scope);
      return await this.repo.listRankKeywords(siteId);
    } catch (err) { this.unavailable(err); }
  }

  async listSites(scope: ClientScope) {
    try { return await this.repo.listSites(scope.restricted ? scope.allowedClientIds : null); }
    catch (err) { this.unavailable(err); }
  }

  async listReports(scope: ClientScope) {
    try { return await this.repo.listReports(scope.restricted ? scope.allowedClientIds : null); }
    catch (err) { this.unavailable(err); }
  }

  async getReport(id: string, scope: ClientScope) {
    try {
      const report = await this.repo.getReport(id);
      if (!report) throw new NotFoundException({ error: 'report_not_found' });
      if (!assertClientAllowed(report.client_id ? String(report.client_id) : null, scope)) {
        throw new ForbiddenException({ error: 'client_scope_denied' });
      }
      return report;
    } catch (err) { this.unavailable(err); }
  }

  async generateReport(input: { siteId: string | null; customerId: string; clientId: string | null; projectId: string | null; customerName: string; domain: string }, scope: ClientScope) {
    if (!assertClientAllowed(input.clientId, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const now = new Date();
    const model = buildWeeklyReport({
      customerName: input.customerName,
      domain: input.domain,
      periodFrom: new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10),
      periodTo: now.toISOString().slice(0, 10),
      issues: [],
      ranks: [],
      geo: [],
      proposalsPending: 0,
    });
    try {
      const hours = approvalTtlHours(await this.repo.approvalTtlHours());
      const id = await this.repo.insertReport({
        siteId: input.siteId,
        customerId: input.customerId,
        clientId: input.clientId,
        projectId: input.projectId,
        title: model.title,
        markdown: model.markdown,
        kpis: model.kpis,
        periodFrom: new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10),
        periodTo: now.toISOString().slice(0, 10),
      });
      await this.repo.insertItem({
        customerId: input.customerId,
        clientId: input.clientId,
        projectId: input.projectId,
        siteId: input.siteId,
        proposalType: 'report',
        workflowCode: 'WF08',
        severity: model.kpis.critical && Number(model.kpis.critical) > 0 ? 'high' : 'low',
        title: model.title,
        payload: { report_id: id, markdown: model.markdown, kpis: model.kpis },
        evidence: {},
        expiresAt: itemExpiresAt(now, hours),
      });
      return { id, status: 'draft_item', site_mutated: false };
    } catch (err) { this.unavailable(err); }
  }

  async reportPdf(id: string, scope: ClientScope) {
    const report = await this.getReport(id, scope);
    if (!report) throw new NotFoundException({ error: 'report_not_found' });
    return renderWeeklyReportPdf({
      title: String(report.title),
      markdown: String(report.content_md ?? ''),
      kpis: (report.kpis as Record<string, number | string>) ?? {},
    });
  }

  async reportPptx(id: string, scope: ClientScope) {
    const report = await this.getReport(id, scope);
    if (!report) throw new NotFoundException({ error: 'report_not_found' });
    return renderWeeklyReportPptx({
      title: String(report.title),
      markdown: String(report.content_md ?? ''),
      kpis: (report.kpis as Record<string, number | string>) ?? {},
    });
  }

  newProjectId(): string {
    return randomUUID();
  }

  async dataStatus(siteId: string, scope: ClientScope) {
    await this.requireSiteData(siteId, scope);
    try { return await this.resultsRepo().dataStatus(siteId); }
    catch (err) { this.unavailable(err); }
  }

  async listSitePages(siteId: string, scope: ClientScope, query: { limit?: string; offset?: string; q?: string; orphan?: string; key?: string }) {
    await this.requireSiteData(siteId, scope);
    const window = pageWindow(query.limit, query.offset);
    try {
      const listed = await this.resultsRepo().listPages(siteId, {
        ...window,
        q: String(query.q || '').trim(),
        orphan: query.orphan === '1' || query.orphan === 'true',
        key: query.key === '1' || query.key === 'true',
      });
      return { rows: listed.rows, ...window, total: listed.total };
    } catch (err) { this.unavailable(err); }
  }

  async updateSiteConfig(siteId: string, scope: ClientScope, body: { max_urls?: number; brand_domains?: string[]; competitors?: unknown[]; url_pattern?: string; sitemap_hosts?: string[] }, actor: string | null = null) {
    await this.requireSiteData(siteId, scope);
    const hosts = body.sitemap_hosts == null ? null : assertHostList(body.sitemap_hosts, 'invalid_sitemap_hosts', 'invalid_sitemap_host');
    const maxUrls = body.max_urls == null ? null : assertMaxUrls(body.max_urls);
    const brandDomains = body.brand_domains == null ? null : assertHostList(body.brand_domains, 'invalid_brand_domains', 'invalid_brand_domain');
    const urlPattern = body.url_pattern == null ? null : assertUrlPattern(body.url_pattern);
    const competitors = body.competitors == null ? null : assertCompetitors(body.competitors);
    try {
      const row = await this.repo.updateSiteConfig(siteId, {
        maxUrls,
        brandDomains,
        competitors,
        urlPattern,
        sitemapHosts: hosts,
        audit: {
          actor,
          diff: { max_urls: maxUrls, sitemap_hosts: hosts, brand_domains: brandDomains, url_pattern: urlPattern, competitors },
        },
      });
      if (!row) throw new NotFoundException({ error: 'site_not_found' });
      return row;
    } catch (err) { this.unavailable(err); }
  }

  async setPageKey(siteId: string, pageId: string, scope: ClientScope, isKey: boolean) {
    if (!isRecordUuid(pageId)) throw new NotFoundException({ error: 'page_not_found' });
    await this.requireSiteData(siteId, scope);
    try {
      const row = await this.resultsRepo().setPageKey(siteId, pageId, isKey === true);
      if (!row) throw new NotFoundException({ error: 'page_not_found' });
      return row;
    } catch (err) { this.unavailable(err); }
  }

  async latestAudit(siteId: string, scope: ClientScope, type: string) {
    if (type !== 'technical' && type !== 'geo_onsite') throw new BadRequestException({ error: 'invalid_audit_type' });
    await this.requireSiteData(siteId, scope);
    try { return await this.resultsRepo().latestAudit(siteId, type); }
    catch (err) { this.unavailable(err); }
  }

  async gscDaily(siteId: string, scope: ClientScope, from: string | null, to: string | null) {
    await this.requireSiteData(siteId, scope);
    try { return await this.resultsRepo().gscDaily(siteId, dayOrNull(from), dayOrNull(to)); }
    catch (err) { this.unavailable(err); }
  }

  async geoSummary(siteId: string, scope: ClientScope, daysRaw?: string) {
    await this.requireSiteData(siteId, scope);
    const days = Math.min(90, Math.max(1, Math.trunc(Number(daysRaw)) || 7));
    try { return await this.resultsRepo().geoSummary(siteId, days); }
    catch (err) { this.unavailable(err); }
  }

  async listClusters(siteId: string, scope: ClientScope, status: string | null, limitRaw?: string, offsetRaw?: string) {
    await this.requireSiteData(siteId, scope);
    const window = pageWindow(limitRaw, offsetRaw);
    try {
      const listed = await this.resultsRepo().listClusters(siteId, status, window.limit, window.offset);
      return { rows: listed.rows, total: listed.total, ...window };
    } catch (err) { this.unavailable(err); }
  }

  async listRankKeywords(siteId: string, scope: ClientScope) {
    await this.requireSiteData(siteId, scope);
    try { return await this.resultsRepo().listRankKeywords(siteId); }
    catch (err) { this.unavailable(err); }
  }

  async rankHistory(siteId: string, scope: ClientScope, limitRaw?: string, offsetRaw?: string) {
    await this.requireSiteData(siteId, scope);
    const window = pageWindow(limitRaw, offsetRaw);
    try {
      const listed = await this.resultsRepo().rankHistory(siteId, window.limit, window.offset);
      return { rows: listed.rows, total: listed.total, ...window };
    } catch (err) { this.unavailable(err); }
  }

  private resultsRepo(): SeoResultsRepository {
    if (!this.results) throw new ServiceUnavailableException({ error: 'seo_agent_not_ready' });
    return this.results;
  }

  /** Unknown and out-of-scope sites are both 404 so a scoped user cannot tell them apart. */
  private async requireSiteData(siteId: string, scope: ClientScope) {
    if (!isRecordUuid(siteId)) throw new NotFoundException({ error: 'site_not_found' });
    let site: Record<string, unknown> | null;
    try { site = await this.repo.getSite(siteId); }
    catch (err) { this.unavailable(err); }
    if (!site) throw new NotFoundException({ error: 'site_not_found' });
    const clientId = site.client_id ? String(site.client_id) : null;
    if (!assertClientAllowed(clientId, scope)) throw new NotFoundException({ error: 'site_not_found' });
    return site;
  }
}

function assertMaxUrls(value: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5000) {
    throw new BadRequestException({ error: 'invalid_max_urls' });
  }
  return value;
}

function assertHostList(hosts: string[], listError: string, itemError: string): string[] {
  if (!Array.isArray(hosts) || hosts.length > 20) throw new BadRequestException({ error: listError });
  return hosts.map((host) => assertHostname(host, itemError));
}

function assertHostname(host: string, error: string): string {
  const name = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name)) {
    throw new BadRequestException({ error, host });
  }
  return name;
}

function assertUrlPattern(value: string): string {
  const pattern = String(value || '').trim();
  if (!pattern.startsWith('/') || pattern.length > 120 || pattern.includes('..') || pattern.includes('://') || /[\s?]/.test(pattern)) {
    throw new BadRequestException({ error: 'invalid_url_pattern' });
  }
  return pattern;
}

function assertCompetitors(value: unknown[]): Array<{ name: string; aliases: string[]; domains: string[] }> {
  if (!Array.isArray(value) || value.length > 30) throw new BadRequestException({ error: 'invalid_competitors' });
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequestException({ error: 'invalid_competitors' });
    const row = item as { name?: unknown; aliases?: unknown; domains?: unknown; domain?: unknown };
    const name = String(row.name || '').trim();
    if (!name || name.length > 120) throw new BadRequestException({ error: 'invalid_competitors' });
    const rawDomains = Array.isArray(row.domains) ? row.domains.map(String) : row.domain ? [String(row.domain)] : [];
    if (rawDomains.length > 10) throw new BadRequestException({ error: 'invalid_competitor_domain' });
    const domains = rawDomains.map((host) => assertHostname(host, 'invalid_competitor_domain'));
    const aliases = Array.isArray(row.aliases) ? row.aliases.map((alias) => String(alias).trim()).filter(Boolean).slice(0, 20) : [];
    return { name, aliases, domains };
  });
}

function pageWindow(limitRaw: unknown, offsetRaw: unknown): { limit: number; offset: number } {
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(limitRaw)) || 25));
  const offset = Math.max(0, Math.trunc(Number(offsetRaw)) || 0);
  return { limit, offset };
}

function dayOrNull(value: string | null): string | null {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function mapBudgetCap(row: Record<string, unknown>): BudgetCap {
  const daily = row.daily_cap_usd == null || row.daily_cap_usd === '' ? null : Number(row.daily_cap_usd);
  const monthly = row.monthly_cap_usd == null || row.monthly_cap_usd === '' ? null : Number(row.monthly_cap_usd);
  return {
    scope: String(row.scope) as BudgetScope,
    scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
    provider: String(row.provider) as BudgetProvider,
    dailyCapUsd: daily != null && Number.isFinite(daily) ? daily : null,
    monthlyCapUsd: monthly != null && Number.isFinite(monthly) ? monthly : null,
    active: row.active !== false,
  };
}
