import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { isRecordUuid } from './seo-client-ref';
import { decideAgentItem, approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { detectSeoEscalation } from '../seo-content/seo-approval-governance';
import { buildSeoExport, buildImportTemplate, SeoImportBundle } from './seo-excel';
import { parseSeoImport } from './seo-excel-import';
import { itemMatchesExport } from './seo-export-filter';
import { GEO_PROMPT_CATALOG } from './data/geo-prompts.catalog';
import { renderWeeklyReportPdf, renderWeeklyReportPptx } from './seo-report-file';
import { buildWeeklyReport, calendarDay, isoWeekBounds, isoWeekLabel, modelFromStored, reportUiStatus, saigonIsoWeek, shapeWeeklyReport, sortedSeoProjectIds } from './seo-report.util';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoResultsRepository } from './seo-results.repository';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { findSeoTemplate, instantiateSeoTemplate, SEO_TEMPLATES } from './seo-templates';
import { BudgetCap, BudgetProvider, BudgetScope } from '../automation-engine/budget-guard.util';
import { decideTestRun, requireOnboardingProject, workerEnabledFromEnv } from './seo-onboarding.util';
import { mapSeoItemQuery } from './seo-item-query';
import { attachSeoItemCustomers, siteFilterLabel } from './seo-item-customer';
import { normalizeGeoIndustry } from './geo-industry';

function missingTable(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === '42P01' || code === '42703';
}

function isoWeek(date: Date): number {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil((((utc.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

@Injectable()
export class SeoAgentService {
  private readonly logger = new Logger(SeoAgentService.name);

  constructor(
    private readonly repo: SeoAgentRepository,
    private readonly results?: SeoResultsRepository,
    private readonly links?: SeoLinkRepository,
    private readonly engine?: AutomationEngineRepository,
    @Optional() @Inject(StaffNotificationsRepository) private readonly notifications?: StaffNotificationsRepository,
  ) {}

  private unavailable(err: unknown): never {
    if (missingTable(err)) {
      throw new ServiceUnavailableException({ error: 'seo_agent_not_ready', message: 'Apply deploy/sql/seo-agent.sql and deploy/sql/seo-agent-batch2.sql' });
    }
    throw err;
  }

  private async customerLookup(ids: string[]): Promise<Map<string, { name: string; code: string | null }>> {
    const rows = typeof this.repo.customersByIds === 'function'
      ? await this.repo.customersByIds(ids)
      : [];
    return new Map(rows.map((row) => [row.id, { name: row.name, code: row.code }]));
  }

  private async enrichItems<T extends object>(rows: T[]): Promise<Array<T & {
    customer_name: string | null;
    customer_code: string | null;
    customer_label: string;
    customer_project_name: string | null;
    customer_link_status: 'ok' | 'missing' | 'mismatch';
    site_customer_id: string | null;
  }>> {
    if (!rows.length) return [];
    const view = (row: T) => row as T & Record<string, unknown>;
    const siteIds = rows.map((row) => {
      const item = view(row);
      const site = item.site && typeof item.site === 'object' ? item.site as { id?: string } : null;
      return String(item.site_id ?? site?.id ?? '');
    }).filter(Boolean);
    const sites = typeof this.repo.sitesByIds === 'function' ? await this.repo.sitesByIds(siteIds) : [];
    const siteMap = new Map(sites.map((site) => [site.id, site]));
    const projectIds = rows.map((row) => {
      const item = view(row);
      const site = item.site && typeof item.site === 'object' ? item.site as { id?: string; seo_project_id?: string } : null;
      const siteId = String(item.site_id ?? site?.id ?? '');
      return String(item.seo_project_id ?? site?.seo_project_id ?? siteMap.get(siteId)?.seo_project_id ?? '');
    }).filter(Boolean);
    const projects = typeof this.repo.projectsByIds === 'function' ? await this.repo.projectsByIds(projectIds) : [];
    const customerIds = [
      ...rows.map((row) => String(view(row).customer_id ?? '')),
      ...sites.map((site) => String(site.customer_id ?? '')),
      ...projects.map((project) => project.customer_id),
    ];
    const customers = await this.customerLookup(customerIds);
    return attachSeoItemCustomers(
      rows.map((row) => {
        const item = view(row);
        const site = item.site && typeof item.site === 'object' ? item.site as Record<string, unknown> : null;
        const siteId = String(item.site_id ?? site?.id ?? '');
        const stored = siteMap.get(siteId);
        return {
          ...row,
          site_id: siteId || item.site_id,
          site_customer_id: item.site_customer_id ?? stored?.customer_id ?? null,
          seo_project_id: item.seo_project_id ?? stored?.seo_project_id ?? null,
          project_name: item.project_name ?? stored?.project_name ?? site?.project_name ?? null,
        };
      }),
      {
        customers,
        projects: new Map(projects.map((project) => [project.id, { customerId: project.customer_id, name: project.name }])),
        sites: new Map(sites.map((site) => [site.id, { customerId: site.customer_id }])),
      },
    );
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
    const slug = industry?.trim() ? normalizeGeoIndustry(industry) : '';
    const rows = slug
      ? GEO_PROMPT_CATALOG.filter((row) => row.industry === slug)
      : GEO_PROMPT_CATALOG;
    return rows;
  }

  async listItems(scope: ClientScope, query: Record<string, string | undefined>) {
    try {
      const ids = scope.restricted ? scope.allowedClientIds : null;
      // project_id is the UUID spend scope. seo_project_id is the seo_aeo.seo_projects SERIAL the UI picker sends.
      const mapped = mapSeoItemQuery(query);
      if (query.customer_id && !/^\d+$/.test(query.customer_id)) throw new BadRequestException({ error: 'invalid_customer_id' });
      if (!this.links) {
        await this.repo.expireDue(ids);
        const rows = await this.enrichItems(await this.repo.listItems(ids, query.status || null));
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
        projectId: mapped.project_id || null,
        seoProjectId: mapped.seo_project_id || null,
        proposalType: query.proposal_type || null,
        severityGroup: query.severity_group || null,
        from: query.from || null,
        to: query.to || null,
        q: query.q ? query.q.trim().replace(/\s+/g, ' ') : null,
        sort: query.sort || null,
        limit,
        offset,
      });
      const counts = await this.repo.itemCounts(ids);
      return { rows: await this.enrichItems(listed.rows), counts, total: listed.total, limit, offset };
    } catch (err) { this.unavailable(err); }
  }

  async itemCounts(scope: ClientScope, query: Record<string, string | undefined> = {}) {
    const mapped = mapSeoItemQuery(query);
    if (query.site_id && !isRecordUuid(query.site_id)) throw new BadRequestException({ error: 'invalid_uuid', field: 'site_id' });
    if (query.customer_id && !/^\d+$/.test(query.customer_id)) throw new BadRequestException({ error: 'invalid_customer_id' });
    if (!this.links) return { pending: { total: 0, by_type: {} }, expiring_soon: { count: 0 }, critical_7d: { count: 0, warning_count: 0 }, decided_month: { approved: 0, rejected: 0, expired: 0 }, tabs: { pending: 0, alerts: 0, reports: 0, done: 0 } };
    await this.links.expireTogether({ notify: false });
    return this.links.itemCounts(scope.restricted ? scope.allowedClientIds : null, {
      siteId: query.site_id || null,
      customerId: query.customer_id || null,
      projectId: mapped.project_id || null,
      seoProjectId: mapped.seo_project_id || null,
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
      const escalation = detectSeoEscalation({
        proposalType: item.proposal_type,
        title: item.title,
        severity: item.severity,
        payload: item.payload_json,
      });
      const [enriched] = await this.enrichItems([item as unknown as Record<string, unknown>]);
      return {
        ...item,
        ...enriched,
        escalation_required: Boolean(item.escalation_required) || escalation.required,
        escalation_reason: item.escalation_reason || escalation.reasons.join('; '),
      };
    } catch (err) { this.unavailable(err); }
  }

  async decide(id: string, scope: ClientScope, positionCode: string | null, decision: 'approved' | 'rejected' | 'changes_requested', note: string | null, actor: string, actorUserId: string | null = null, selection?: { selectedIds?: string[]; excludedIds?: string[] }) {
    const item = await this.getItem(id, scope);
    if (!item) throw new NotFoundException({ error: 'item_not_found' });
    if (item.kind === 'alert') throw new BadRequestException({ error: 'alert_not_decided' });
    const backup =
      typeof this.repo.isBackupApprover === 'function'
        ? await this.repo.isBackupApprover(item.customer_id, actor, actorUserId)
        : false;
    const result = decideAgentItem({
      positionCode,
      status: item.status,
      expiresAt: item.expires_at ? new Date(item.expires_at) : new Date(Date.now() + 3600_000),
      now: new Date(),
      decision,
      note,
      isBackupApprover: backup,
      escalationRequired: Boolean(item.escalation_required),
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
      if (typeof this.repo.writeDecisionAudit === 'function') {
        await this.repo.writeDecisionAudit({
          itemId: id,
          action: decision === 'changes_requested' ? 'changes_requested' : result.nextStatus === 'rejected' ? 'rejected' : 'approved',
          actor,
          role: positionCode ?? '',
          backup: Boolean(result.backupApprover),
          note,
        });
      }
      if (result.nextStatus === 'approved' && item.proposal_type === 'report') await this.notifyApprovedReport(item, actorUserId);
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
      if (linked.status === 'approved' && item.proposal_type === 'report') await this.notifyApprovedReport(item, actorUserId);
      return { id: linked.itemId, status: linked.status, site_mutated: false as const, item: await this.getItem(id, scope) };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'link_selection_empty' || code === 'link_selection_conflict') throw new BadRequestException({ error: code });
      throw err;
    }
  }

  /** Used after a linked (item or approval side) decision, where only the item id is known. */
  async notifyApprovedReportById(itemId: string, actorUserId: string | null) {
    const item = await this.repo.getItem(itemId);
    if (item && item.proposal_type === 'report' && item.status === 'approved') await this.notifyApprovedReport(item, actorUserId);
  }

  async notifyApprovedReport(item: { title: string; customer_id: string; payload_json: Record<string, unknown> }, actorUserId: string | null) {
    if (!this.notifications) return;
    const reportId = String(item.payload_json.report_id ?? '');
    if (!reportId) return;
    const requestedBy = item.payload_json.requested_by == null ? null : String(item.payload_json.requested_by);
    const projectIds = Array.isArray(item.payload_json.seo_project_ids)
      ? item.payload_json.seo_project_ids.map(String).filter((id) => /^[1-9]\d*$/.test(id))
      : [];
    const owners = await this.repo.customerOwnerStaffIds(String(item.customer_id), projectIds).catch((err: unknown) => {
      this.logger.error(`seo report owner lookup failed report=${reportId}: ${err instanceof Error ? err.message : err}`);
      return [] as string[];
    });
    const recipients = [...new Set([actorUserId, requestedBy, ...owners].filter((id): id is string => Boolean(id)))];
    const userIds = new Set<string>();
    for (const recipient of recipients) {
      const userId = await this.notifications.resolveUserId(recipient);
      if (userId) userIds.add(userId);
    }
    for (const userId of userIds) {
      try {
        await this.notifications.create({
          user_id: userId,
          kind: 'seo_weekly_report',
          title: 'Báo cáo tuần đã được duyệt',
          body: `${item.title}. Mở báo cáo trong CRM để tải PDF. Email sẽ gửi sau.`,
          link_href: `/seo/agent/reports/${reportId}`,
          meta_json: { report_id: reportId },
        });
      } catch (err) {
        this.logger.error(`seo report notification failed report=${reportId} user=${userId}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  async previewImport(buffer: Buffer, positionCode: string | null) {
    const parsed = await parseSeoImport(buffer);
    const approver = isAutomationApprover(positionCode);
    let capsToApply = 0;
    let capsSkipped = 0;
    for (const bundle of parsed.bundles) {
      const count = bundle.caps?.length ?? 0;
      if (approver) capsToApply += count;
      else capsSkipped += count;
    }
    if (!approver && capsSkipped) {
      parsed.warnings.push({ sheet: 'Workflow & Ngân sách', row: 0, message: 'bỏ qua: chỉ CEO/MKL đặt trần' });
    }
    return {
      ...parsed,
      summary: { ...parsed.summary, caps_to_apply: capsToApply, caps_skipped: capsSkipped },
      bundle: parsed.bundles[0] ?? null,
    };
  }

  async commitImport(buffer: Buffer, scope: ClientScope, actor: string | null, positionCode: string | null) {
    const parsed = await parseSeoImport(buffer);
    if (!parsed.bundles.length) {
      throw new BadRequestException({ error: 'import_invalid', errors: parsed.errors, warnings: parsed.warnings });
    }
    const approver = isAutomationApprover(positionCode);
    const sites: Array<{ projectName: string; clientId: string | null; siteId?: string; status?: string; site_mutated?: boolean; error?: string }> = [];
    for (const bundle of parsed.bundles) {
      const caps = approver
        ? (bundle.caps ?? []).filter((cap) => cap.dailyCapUsd != null).map((cap) => ({ provider: cap.provider === 'all' ? 'all' : cap.provider, dailyCapUsd: cap.dailyCapUsd }))
        : [];
      const stamped = { ...bundle, instantiateWorkflows: true };
      if (stamped.projectId && /^\d+$/.test(stamped.projectId)) {
        stamped.seoProjectId = stamped.projectId;
        stamped.projectId = null;
      }
      try {
        const saved = await this.saveBundle(stamped, scope, actor, caps);
        sites.push({ projectName: bundle.projectName, clientId: bundle.clientId, siteId: saved?.siteId, status: saved?.status ?? 'draft', site_mutated: false });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Không ghi được site';
        sites.push({ projectName: bundle.projectName, clientId: bundle.clientId, error: message });
      }
    }
    return { sites, errors: parsed.errors, warnings: parsed.warnings, summary: parsed.summary };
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
      if (input.siteId && isRecordUuid(input.siteId)) {
        const existing = await this.repo.findLiveSeoWorkflow({
          siteId: input.siteId,
          templateCode: template.code,
          clientId,
        });
        if (existing) return { id: existing, status: 'draft' as const, activates: false as const };
      }
      const id = await this.repo.insertDraftWorkflow(workflow, input.customerId, input.projectId, clientId, actor);
      return { id, status: 'draft' as const, activates: false as const };
    } catch (err) { this.unavailable(err); }
  }

  async exportWorkbook(scope: ClientScope, filter: {
    customerId: string;
    siteId?: string | null;
    seoProjectIds?: string[];
    statuses?: string[];
    types?: string[];
    from?: string | null;
    to?: string | null;
    includeHistory?: boolean;
    includeChart?: boolean;
  }) {
    if (!/^[1-9]\d*$/.test(filter.customerId)) throw new BadRequestException({ error: 'customer_required' });
    await this.assertCustomerVisible(filter.customerId, scope);
    const customerName = await this.repo.customerName(filter.customerId) ?? filter.customerId;
    const types = filter.types?.length ? filter.types : ['proposals', 'alerts', 'links', 'weekly'];
    const queried = await this.repo.listItemsForExport(scope.restricted ? scope.allowedClientIds : null, {
      customerId: filter.customerId,
      siteId: filter.siteId || null,
      seoProjectIds: (filter.seoProjectIds ?? []).filter((id) => /^[1-9]\d*$/.test(id)),
      statuses: filter.statuses ?? [],
      types,
      from: filter.from || null,
      to: filter.to || null,
    });
    const rows = (await this.enrichItems(queried)).filter((row) => itemMatchesExport(row, {
      customerId: filter.customerId,
      siteId: filter.siteId,
      seoProjectIds: filter.seoProjectIds,
      statuses: filter.statuses,
      types,
      from: filter.from,
      to: filter.to,
    }));
    const blank = '—';
    const severity = (value: string) => value === 'critical' ? 'Nghiêm trọng' : value === 'high' || value === 'medium' ? 'Cảnh báo' : 'Thông tin';
    const status = (value: string) => value === 'pending' ? 'Chờ duyệt' : value === 'approved' ? 'Đã duyệt' : value === 'rejected' ? 'Từ chối' : value === 'expired' ? 'Hết hạn' : 'Thông tin';
    const typeName: Record<string, string> = {
      schema_jsonld: 'Schema JSON-LD', content_brief: 'Brief', content_draft: 'Bản nháp nội dung',
      internal_links: 'Link nội bộ', technical_fix: 'Sửa kỹ thuật', onpage: 'On-page', keyword_cluster: 'Cụm từ khoá',
    };
    const proposals = rows.filter((row) => types.includes('proposals') && row.proposal_type !== 'alert' && row.proposal_type !== 'report' && row.proposal_type !== 'report_narrative').map((row) => ({
      client_id: row.client_id ?? '',
      khach_hang: String(row.customer_label || customerName),
      du_an: String(row.customer_project_name || row.project_name || blank),
      external_ref: row.id,
      workflow: row.workflow_code ?? '',
      loai: typeName[row.proposal_type] ?? 'Đề xuất',
      site: row.domain ?? '',
      tieu_de: row.title,
      muc_do: severity(row.severity),
      trang_thai: status(row.status),
      tao_luc: row.created_at,
      het_han: row.expires_at,
      nguoi_quyet_dinh: row.decided_by ?? '',
      ghi_chu_mau: '',
    }));
    const alerts = rows.filter((row) => types.includes('alerts') && (row.proposal_type === 'alert' || row.kind === 'alert')).map((row) => ({
      client_id: row.client_id ?? '',
      khach_hang: String(row.customer_label || customerName),
      du_an: String(row.customer_project_name || row.project_name || blank),
      external_ref: row.id,
      workflow: row.workflow_code ?? '',
      site: row.domain ?? '',
      noi_dung: row.title,
      muc_do: severity(row.severity),
      trang_thai: row.status === 'open' || row.proposal_type === 'alert' ? 'Thông tin' : status(row.status),
      tao_luc: row.created_at,
      ghi_chu_mau: '',
    }));
    const end = filter.to ? new Date(`${filter.to}T00:00:00Z`) : new Date();
    const weekCurrent = isoWeek(end);
    return buildSeoExport({
      customerName,
      projects: '',
      from: filter.from ?? '',
      to: filter.to ?? '',
      exportedAt: `${new Date().toISOString().slice(0, 10)} (giờ UTC+7)`,
      source: 'CRM › SEO Agent',
      weekPrev: weekCurrent - 1,
      weekCurrent,
      proposals,
      alerts,
      ranks: [],
      clusters: [],
      links: rows.filter((row) => types.includes('links') && row.proposal_type === 'internal_links').flatMap((row) => {
        const suggestions = (row.payload_json.suggestions as Array<Record<string, unknown>>) || [];
        return suggestions.map((item) => ({
          client_id: row.client_id ?? '',
          khach_hang: String(row.customer_label || customerName),
          du_an: String(row.customer_project_name || row.project_name || blank),
          'trang_mo_coi (dich)': String(item.orphanUrl ?? item.target_url ?? ''),
          trang_nguon_de_xuat: String(item.sourceUrl ?? item.source_url ?? ''),
          anchor_text: String(item.anchorText ?? item.anchor_text ?? ''),
          do_lien_quan: String(item.similarity ?? item.relevance ?? ''),
          chon_duyet: item.selected === false ? 'Không' : 'Có',
          trang_thai: status(row.status),
          ghi_chu_mau: '',
        }));
      }),
      history: filter.includeHistory === false || typeof this.repo.listExportHistory !== 'function'
        ? []
        : (await this.repo.listExportHistory(rows.map((row) => row.id))).map((event) => ({
        client_id: String(event.client_id ?? ''),
        khach_hang: customerName,
        du_an: String(event.project_name || blank),
        external_ref: String(event.item_id ?? event.external_ref ?? ''),
        su_kien: String(event.action ?? ''),
        nguoi_thuc_hien: String(event.actor ?? ''),
        thoi_gian: event.created_at != null ? String(event.created_at) : '',
        ghi_chu_quyet_dinh: String(event.note ?? ''),
        ghi_chu_mau: '',
      })),
      weekly: types.includes('weekly') ? await this.weeklyExportRows(scope, filter, customerName) : [],
      summaryMetrics: [
        { label: 'Đề xuất chờ duyệt', value: String(proposals.filter((row) => row.trang_thai === 'Chờ duyệt').length), delta: blank },
        { label: 'Đề xuất đã duyệt', value: String(proposals.filter((row) => row.trang_thai === 'Đã duyệt').length), delta: blank },
        { label: 'Đề xuất từ chối', value: String(proposals.filter((row) => row.trang_thai === 'Từ chối').length), delta: blank },
        { label: 'Đề xuất hết hạn', value: String(proposals.filter((row) => row.trang_thai === 'Hết hạn').length), delta: blank },
        { label: 'Cảnh báo', value: String(alerts.length), delta: blank },
        { label: 'Lượt click', value: blank, delta: blank },
      ],
      includeHistory: filter.includeHistory !== false,
      includeChart: filter.includeChart !== false,
    });
  }

  async customerLabel(customerId: string): Promise<string> {
    return await this.repo.customerName(customerId) ?? 'Khách hàng';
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

  async siteStore(siteId: string, scope: ClientScope) {
    try {
      await this.requireSite(siteId, scope);
      return await this.repo.loadStore(siteId);
    } catch (err) { this.unavailable(err); }
  }

  async listSites(scope: ClientScope) {
    try {
      const rows = await this.repo.listSites(scope.restricted ? scope.allowedClientIds : null);
      const customers = await this.customerLookup(rows.map((row) => String(row.customer_id ?? '')));
      return rows.map((row) => {
        const customerId = String(row.customer_id ?? '');
        const customer = customers.get(customerId);
        return {
          ...row,
          customer_name: customer?.name ?? null,
          customer_code: customer?.code ?? null,
          site_label: siteFilterLabel({
            domain: String(row.domain ?? ''),
            customerId,
            customerName: customer?.name ?? null,
            projectName: row.project_name ? String(row.project_name) : null,
            siteId: row.id ? String(row.id) : null,
          }),
        };
      });
    }
    catch (err) { this.unavailable(err); }
  }

  async listReports(scope: ClientScope, filter: { customerId?: string | null; projectIds?: string[]; week?: string | null; limit?: number; offset?: number }) {
    try {
      const bounds = filter.week ? isoWeekBounds(filter.week) : null;
      const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
      const offset = Math.max(filter.offset ?? 0, 0);
      const page = await this.repo.listReports(scope.restricted ? scope.allowedClientIds : null, {
        customerId: filter.customerId && /^[1-9]\d*$/.test(filter.customerId) ? filter.customerId : null,
        seoProjectIds: (filter.projectIds ?? []).filter((id) => /^[1-9]\d*$/.test(id)),
        from: bounds?.from ?? null,
        to: bounds?.endExclusive ?? null,
        limit,
        offset,
      });
      const rows = page.rows.map((row) => ({
        id: String(row.id),
        title: String(row.title ?? 'Báo cáo tuần'),
        status: reportUiStatus(row.item_status == null ? null : String(row.item_status)),
        week: row.period_from ? { iso: isoWeekLabel(dayText(row.period_from)), from: dayText(row.period_from), to: dayText(row.period_to) } : null,
        scope_label: row.customer_name == null ? null : String(row.customer_name),
        created_at: row.created_at == null ? null : String(row.created_at),
      }));
      return { rows, total: page.total, limit, offset };
    } catch (err) {
      if (err instanceof Error && err.message === 'invalid_week') throw new BadRequestException({ error: 'invalid_week' });
      this.unavailable(err);
    }
  }

  async getReport(id: string, scope: ClientScope) {
    try {
      const report = await this.repo.getReport(id);
      if (!report) throw new NotFoundException({ error: 'report_not_found' });
      if (!assertClientAllowed(report.client_id ? String(report.client_id) : null, scope)) {
        throw new ForbiddenException({ error: 'client_scope_denied' });
      }
      return shapeWeeklyReport(report);
    } catch (err) { this.unavailable(err); }
  }

  async generateReport(input: { customerId: string; projectIds?: string[]; week?: string | null; clientId?: string | null; siteId?: string | null; requestedBy?: string | null; executionId?: string | null }, scope: ClientScope) {
    if (!/^[1-9]\d*$/.test(input.customerId)) throw new BadRequestException({ error: 'customer_required' });
    await this.assertCustomerVisible(input.customerId, scope);
    const projectIds = sortedSeoProjectIds(input.projectIds);
    let bounds: ReturnType<typeof isoWeekBounds>;
    try {
      bounds = isoWeekBounds(input.week?.trim() || saigonIsoWeek());
    } catch (err) {
      if (err instanceof Error && err.message === 'invalid_week') throw new BadRequestException({ error: 'invalid_week' });
      throw err;
    }
    const scopeSiteId = projectIds.length ? null : (input.siteId ?? null);
    const existing = await this.repo.findWeeklyReport(input.customerId, bounds.from, projectIds, scopeSiteId);
    if (existing) throw new ConflictException({ error: 'report_exists', id: existing.id, item_id: existing.itemId });
    let sites = await this.repo.customerSites(input.customerId, projectIds);
    if (input.siteId) {
      const match = sites.find((row) => row.id === input.siteId);
      if (match) sites = [match];
    }
    const clientId = input.clientId ?? sites.find((site) => site.client_id)?.client_id ?? null;
    if (!assertClientAllowed(clientId, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const site = input.siteId ? sites.find((row) => row.id === input.siteId) ?? null : sites.length === 1 ? sites[0] : null;
    const customerName = await this.repo.customerName(input.customerId) ?? 'Khách hàng';
    const domain = [...new Set(sites.map((row) => row.domain).filter(Boolean))].join(' + ') || 'chưa có site';
    const facts = await this.repo.reportFacts(input.customerId, `${bounds.from}T00:00:00+07:00`, `${bounds.endExclusive}T00:00:00+07:00`, projectIds);
    const model = buildWeeklyReport({
      customerName,
      domain,
      periodFrom: bounds.from,
      periodTo: bounds.to,
      issues: facts.alerts.map((alert) => ({ severity: alert.severity, code: alert.workflow_code ?? 'WF', message: alert.text })),
      ranks: [],
      geo: [],
      proposalsPending: facts.pending,
      avgRank: facts.avgPosition,
      top10: facts.top10,
    });
    model.approved = facts.approved;
    model.total = facts.total;
    const kpis = {
      proposals: { approved: facts.approved, total: facts.total, pending: facts.pending },
      top10: facts.top10,
      critical: model.critical,
      high: model.high,
      alerts: facts.alerts,
      ranks: facts.ranks,
      seo_project_ids: projectIds,
      site_id: scopeSiteId,
      requested_by: input.requestedBy ?? null,
      ...(facts.avgPosition == null ? {} : { avg_position: { value: facts.avgPosition } }),
      ...(facts.distribution ? { rank_distribution: facts.distribution } : {}),
    };
    try {
      const hours = approvalTtlHours(await this.repo.approvalTtlHours());
      const id = await this.repo.insertReport({
        siteId: site?.id ?? null,
        customerId: input.customerId,
        clientId,
        projectId: null,
        title: model.title,
        markdown: model.markdown,
        kpis,
        periodFrom: bounds.from,
        periodTo: bounds.to,
      });
      const itemId = await this.repo.insertItem({
        customerId: input.customerId,
        clientId,
        projectId: null,
        siteId: site?.id ?? null,
        proposalType: 'report',
        workflowCode: 'WF08',
        executionId: input.executionId ?? null,
        severity: Number(kpis.critical) > 0 ? 'high' : 'low',
        title: model.title,
        payload: { report_id: id, markdown: model.markdown, kpis, requested_by: input.requestedBy ?? null, seo_project_ids: projectIds },
        evidence: {},
        expiresAt: itemExpiresAt(new Date(), hours),
      });
      return { id, item_id: itemId, status: 'pending_approval', site_mutated: false };
    } catch (err) { this.unavailable(err); }
  }

  async reportPdf(id: string, scope: ClientScope) {
    return renderWeeklyReportPdf(await this.approvedReportModel(id, scope));
  }

  async reportPptx(id: string, scope: ClientScope) {
    return renderWeeklyReportPptx(await this.approvedReportModel(id, scope));
  }

  private async approvedReportModel(id: string, scope: ClientScope) {
    const raw = await this.repo.getReport(id);
    if (!raw) throw new NotFoundException({ error: 'report_not_found' });
    if (!assertClientAllowed(raw.client_id ? String(raw.client_id) : null, scope)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    const shaped = shapeWeeklyReport(raw);
    if (shaped.status !== 'approved') {
      throw new ForbiddenException({ error: 'report_not_approved', message: 'Chỉ tải được khi CEO / MKL đã duyệt báo cáo.' });
    }
    return modelFromStored(raw, shaped);
  }

  private async weeklyExportRows(scope: ClientScope, filter: { customerId: string; seoProjectIds?: string[]; from?: string | null; to?: string | null }, customerName: string) {
    const rows = await this.repo.listReportsForExport(scope.restricted ? scope.allowedClientIds : null, {
      customerId: filter.customerId,
      seoProjectIds: (filter.seoProjectIds ?? []).filter((id) => /^[1-9]\d*$/.test(id)),
      from: filter.from || null,
      toExclusive: filter.to ? nextIsoDay(filter.to) : null,
    });
    return rows.map((row) => {
      const kpis = row.kpis && typeof row.kpis === 'object' ? row.kpis as Record<string, unknown> : {};
      const proposals = kpis.proposals && typeof kpis.proposals === 'object' ? kpis.proposals as Record<string, unknown> : {};
      const avg = kpis.avg_position && typeof kpis.avg_position === 'object' ? (kpis.avg_position as Record<string, unknown>).value : null;
      const status = reportUiStatus(row.item_status == null ? null : String(row.item_status));
      return {
        client_id: row.client_id == null ? '' : String(row.client_id),
        khach_hang: customerName,
        du_an: String(row.project_name || row.domain || '—'),
        tuan: row.period_from ? isoWeekLabel(dayText(row.period_from)) : '',
        tu_ngay: dayText(row.period_from),
        den_ngay: dayText(row.period_to),
        luot_click: '—',
        luot_hien_thi: '—',
        ctr: '—',
        vi_tri_trung_binh: avg == null ? '—' : String(avg),
        geo_share_of_voice: '—',
        de_xuat_da_duyet: proposals.approved == null ? '—' : String(proposals.approved),
        de_xuat_tong: proposals.total == null ? '—' : String(proposals.total),
        trang_thai_bao_cao: status === 'approved' ? 'Đã duyệt' : status === 'rejected' ? 'Từ chối' : status === 'expired' ? 'Hết hạn' : 'Chờ duyệt',
        external_ref: String(row.id ?? ''),
      };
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

function dayText(value: unknown): string {
  return calendarDay(value);
}

function nextIsoDay(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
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
