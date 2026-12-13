import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ClientScope, assertClientAllowed, pickOnboardingClientId } from './seo-scope.util';
import { decideAgentItem, approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { buildSeoExport, buildImportTemplate, parseSeoWorkbook, SeoImportBundle } from './seo-excel';
import { GEO_PROMPT_CATALOG } from './data/geo-prompts.catalog';
import { renderWeeklyReportPdf, renderWeeklyReportPptx } from './seo-report-file';
import { buildWeeklyReport } from './seo-report.util';
import { SeoAgentRepository } from './seo-agent.repository';
import { findSeoTemplate, instantiateSeoTemplate, SEO_TEMPLATES } from './seo-templates';

function missingTable(err: unknown): boolean {
  return (err as { code?: string }).code === '42P01';
}

@Injectable()
export class SeoAgentService {
  constructor(private readonly repo: SeoAgentRepository) {}

  private unavailable(err: unknown): never {
    if (missingTable(err)) {
      throw new ServiceUnavailableException({ error: 'seo_agent_not_ready', message: 'Apply deploy/sql/seo-agent.sql' });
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

  async listItems(scope: ClientScope, status: string | null) {
    try {
      await this.repo.expireDue(scope.restricted ? scope.allowedClientIds : null);
      const ids = scope.restricted ? scope.allowedClientIds : null;
      const rows = await this.repo.listItems(ids, status);
      const counts = await this.repo.itemCounts(ids);
      return { rows, counts };
    } catch (err) { this.unavailable(err); }
  }

  async getItem(id: string, scope: ClientScope) {
    try {
      const item = await this.repo.getItem(id);
      if (!item) throw new NotFoundException({ error: 'item_not_found' });
      if (!assertClientAllowed(item.client_id, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
      return item;
    } catch (err) { this.unavailable(err); }
  }

  async decide(id: string, scope: ClientScope, positionCode: string | null, decision: 'approved' | 'rejected', note: string | null, actor: string) {
    const item = await this.getItem(id, scope);
    if (!item) throw new NotFoundException({ error: 'item_not_found' });
    const result = decideAgentItem({
      positionCode,
      status: item.status,
      expiresAt: new Date(item.expires_at),
      now: new Date(),
      decision,
      note,
    });
    if (!result.ok) {
      if (result.nextStatus === 'expired') {
        await this.repo.decideItem(id, 'expired', actor, 'ttl');
      }
      if (result.httpStatus === 403) throw new ForbiddenException({ error: result.error });
      if (result.httpStatus === 400) throw new BadRequestException({ error: result.error });
      throw new ConflictException({ error: result.error });
    }
    await this.repo.decideItem(id, result.nextStatus === 'rejected' ? 'rejected' : 'approved', actor, note);
    return { id, status: result.nextStatus, site_mutated: result.siteMutated };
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

  async onboard(bundle: SeoImportBundle, scope: ClientScope, actor: string | null) {
    return this.saveBundle(bundle, scope, actor);
  }

  private async saveBundle(bundle: SeoImportBundle, scope: ClientScope, actor: string | null) {
    const lookedUp = bundle.clientId
      ? null
      : await this.repo.findClientIdForOnboarding(bundle.customerName, bundle.domain).catch(() => null);
    const clientId = pickOnboardingClientId({
      explicit: bundle.clientId,
      restricted: scope.restricted,
      allowedClientIds: scope.allowedClientIds,
      lookedUp,
    });
    const stamped = { ...bundle, clientId };
    if (!assertClientAllowed(stamped.clientId, scope)) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    const workflows = bundle.workflows.map((code) => {
      const template = findSeoTemplate(code);
      if (!template) throw new BadRequestException({ error: 'unknown_template', code });
      return instantiateSeoTemplate(template, {
        customerId: stamped.customerId,
        customerName: stamped.customerName,
        projectId: bundle.projectId,
        clientId: stamped.clientId,
        siteId: null,
        requestedStatus: 'active',
      });
    });
    if (workflows.some((workflow) => workflow.status !== 'draft' || workflow.activates)) {
      throw new ConflictException({ error: 'template_must_stay_draft' });
    }
    try {
      const saved = await this.repo.saveOnboarding(stamped, workflows, actor);
      return { ...saved, status: 'draft' as const, site_mutated: false };
    } catch (err) { this.unavailable(err); }
  }

  async instantiate(code: string, input: { customerId: string; projectId: string | null; clientId: string | null; siteId: string | null }, scope: ClientScope, actor: string | null) {
    const template = findSeoTemplate(code);
    if (!template) throw new NotFoundException({ error: 'template_not_found', code });
    const clientId = pickOnboardingClientId({
      explicit: input.clientId,
      restricted: scope.restricted,
      allowedClientIds: scope.allowedClientIds,
      lookedUp: null,
    });
    if (!assertClientAllowed(clientId, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const workflow = instantiateSeoTemplate(template, { ...input, clientId, requestedStatus: 'active' });
    if (workflow.status !== 'draft') throw new ConflictException({ error: 'template_must_stay_draft' });
    try {
      const id = await this.repo.insertDraftWorkflow(workflow, input.customerId, input.projectId, clientId, actor);
      return { id, status: 'draft' as const, activates: false as const };
    } catch (err) { this.unavailable(err); }
  }

  async exportWorkbook(scope: ClientScope, customerName: string) {
    const data = await this.listItems(scope, null);
    const rows = data?.rows ?? [];
    const proposals = rows.filter((row) => row.proposal_type !== 'alert' && row.proposal_type !== 'report').map((row) => ({
      client_id: row.client_id ?? '',
      khach_hang: customerName,
      du_an: row.domain ?? '',
      external_ref: row.id,
      workflow: row.workflow_code ?? '',
      loai: row.proposal_type,
      site: row.domain ?? '',
      tieu_de: row.title,
      muc_do: row.severity,
      trang_thai: row.status,
      tao_luc: row.created_at,
      het_han: row.expires_at,
    }));
    const alerts = rows.filter((row) => row.severity === 'critical' || row.proposal_type === 'alert').map((row) => ({
      client_id: row.client_id ?? '',
      khach_hang: customerName,
      du_an: row.domain ?? '',
      external_ref: row.id,
      workflow: row.workflow_code ?? '',
      site: row.domain ?? '',
      noi_dung: row.title,
      muc_do: row.severity,
      trang_thai: row.status,
      tao_luc: row.created_at,
    }));
    return buildSeoExport({
      customerName,
      period: new Date().toISOString().slice(0, 10),
      proposals,
      alerts,
      ranks: [],
      clusters: [],
      links: rows.filter((row) => row.proposal_type === 'internal_links').flatMap((row) => {
        const suggestions = (row.payload_json.suggestions as Array<Record<string, unknown>>) || [];
        return suggestions.map((item) => ({
          'trang_mo_coi (dich)': String(item.orphanUrl ?? ''),
          trang_nguon_de_xuat: String(item.sourceUrl ?? ''),
          anchor_text: String(item.anchorText ?? ''),
          do_lien_quan: String(item.similarity ?? ''),
          trang_thai: row.status,
        }));
      }),
      history: [],
    });
  }

  async templateWorkbook() {
    return buildImportTemplate();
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
        severity: 'info',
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
}
