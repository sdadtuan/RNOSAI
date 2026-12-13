import { Injectable, Optional } from '@nestjs/common';
import { BudgetCap, BudgetProvider, evaluateBudget } from '../automation-engine/budget-guard.util';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoNodeExecutor, SeoNodeRunRequest, SeoNodeRunResult } from '../automation-engine/seo-node.port';
import { dispatchSeoHttp } from './seo-http';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';
import { previousSaigonIsoWeek } from './seo-report.util';

@Injectable()
export class SeoAgentNodeRunner implements SeoNodeExecutor {
  constructor(
    private readonly seo: SeoAgentRepository,
    private readonly engine: AutomationEngineRepository,
    @Optional() private readonly reports?: SeoAgentService,
  ) {}

  async run(request: SeoNodeRunRequest): Promise<SeoNodeRunResult> {
    const siteId = String(request.config.site_id || request.execution.context_json.site_id || '');
    const loaded = siteId ? await this.seo.loadStore(siteId) : null;
    const siteRow = loaded?.site as Record<string, unknown> | null | undefined;
    const site: SeoSiteContext | null = siteRow ? {
      id: String(siteRow.id),
      domain: String(siteRow.domain),
      baseUrl: String(siteRow.base_url),
      sitemapUrl: siteRow.sitemap_url ? String(siteRow.sitemap_url) : null,
      gscProperty: siteRow.gsc_property ? String(siteRow.gsc_property) : null,
      industry: siteRow.industry ? String(siteRow.industry) : null,
      brandNames: (siteRow.brand_names as string[]) || [],
      brandDomains: (siteRow.brand_domains as string[]) || [],
      competitors: (siteRow.competitors as SeoSiteContext['competitors']) || [],
      ownerAuthorized: siteRow.owner_authorized === true,
      maxUrls: Number(siteRow.max_urls || 500),
      name: String(siteRow.project_name || siteRow.domain),
    } : null;
    if (request.nodeType === 'seo_weekly_report' && this.reports) {
      return this.runWeeklyReport(request, site, siteRow ?? null);
    }
    const store = emptyStore(loaded);
    const caps = await this.caps();
    const spendCache = new Map<string, { global: { dailyUsd: number; monthlyUsd: number }; customer: { dailyUsd: number; monthlyUsd: number } | null; project: { dailyUsd: number; monthlyUsd: number } | null }>();
    for (const provider of ['openai', 'gemini', 'perplexity', 'dataforseo', 'pagespeed', 'gsc', 'all', 'other'] as BudgetProvider[]) {
      spendCache.set(provider, {
        global: await this.engine.spend('global', null, provider),
        customer: request.execution.customer_id ? await this.engine.spend('customer', request.execution.customer_id, provider) : null,
        // project_id is the UUID spend scope: an Excel UUID, or the site id. It is not seo_projects.id.
        project: request.execution.project_id ? await this.engine.spend('project', request.execution.project_id, provider) : null,
      });
    }
    const result = await executeSeoNode({
      nodeType: request.nodeType,
      config: request.config,
      site,
      store,
      env: process.env,
      http: dispatchSeoHttp,
      budget: (provider, costUsd) => {
        const cached = spendCache.get(provider);
        const spend = cached ?? { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: null, project: null };
        return evaluateBudget({
          provider,
          costUsd,
          customerId: request.execution.customer_id,
          projectId: request.execution.project_id,
          caps,
          spend,
        });
      },
    });
    if (result.status === 'ok' && result.costs.length && request.execution.id) {
      for (const cost of result.costs) {
        if (cost.costUsd < 0) continue;
        await this.engine.insertCost({
          executionId: request.execution.id,
          nodeKey: request.nodeKey,
          provider: cost.provider,
          costUsd: cost.costUsd,
          customerId: request.execution.customer_id,
          projectId: request.execution.project_id,
        });
      }
    }
    if (result.status === 'ok' && site) {
      const hours = approvalTtlHours(await this.seo.approvalTtlHours());
      const title = String(result.output.seo_approval_title || request.nodeType);
      const itemId = await this.seo.insertItem({
        customerId: String(siteRow?.customer_id || request.execution.customer_id || ''),
        clientId: request.execution.client_id,
        projectId: request.execution.project_id,
        siteId: site.id,
        proposalType: proposalType(request.nodeType),
        workflowCode: null,
        severity: 'info',
        title,
        payload: result.output,
        evidence: { node: request.nodeType },
        expiresAt: itemExpiresAt(new Date(), hours),
      });
      result.output.seo_item_id = itemId;
    }
    return {
      status: result.status,
      error: result.error,
      output: result.output,
      contextPatch: result.status === 'ok' ? {
        seo_item_id: result.output.seo_item_id,
        seo_approval_title: result.output.seo_approval_title,
        seo_approval_summary: result.output.seo_approval_summary,
      } : undefined,
    };
  }

  private async runWeeklyReport(
    request: SeoNodeRunRequest,
    site: SeoSiteContext | null,
    siteRow: Record<string, unknown> | null,
  ): Promise<SeoNodeRunResult> {
    const customerId = String(siteRow?.customer_id || request.execution.customer_id || '');
    if (!/^[1-9]\d*$/.test(customerId) || !this.reports) {
      return { status: 'error', error: 'customer_required', output: {} };
    }
    let projectIds: string[] = [];
    try {
      const sites = await this.seo.customerSites(customerId, []);
      const match = site ? sites.find((row) => row.id === site.id) : sites[0];
      if (match?.seo_project_id && /^[1-9]\d*$/.test(match.seo_project_id)) projectIds = [match.seo_project_id];
    } catch {
      projectIds = [];
    }
    try {
      const created = await this.reports.generateReport({
        customerId,
        projectIds,
        week: previousSaigonIsoWeek(new Date()),
        clientId: request.execution.client_id,
        siteId: site?.id ?? null,
        requestedBy: null,
      }, { restricted: false, allowedClientIds: [] });
      return {
        status: 'ok',
        output: { report_id: created.id, seo_item_id: created.item_id, seo_approval_title: 'Báo cáo tuần' },
        contextPatch: { seo_item_id: created.item_id, report_id: created.id, seo_approval_title: 'Báo cáo tuần' },
      };
    } catch (err) {
      const response = err && typeof err === 'object' && 'getResponse' in err && typeof (err as { getResponse: () => unknown }).getResponse === 'function'
        ? (err as { getResponse: () => unknown }).getResponse()
        : null;
      const body = response && typeof response === 'object' ? response as Record<string, unknown> : {};
      const code = body.error == null ? (err instanceof Error ? err.message : 'seo_report_failed') : String(body.error);
      if (code === 'report_exists') {
        const reportId = body.id == null ? '' : String(body.id);
        const itemId = body.item_id == null ? null : String(body.item_id);
        return {
          status: 'ok',
          output: { report_id: reportId, seo_item_id: itemId, seo_approval_title: 'Báo cáo tuần', already_exists: true },
          contextPatch: { report_id: reportId, seo_item_id: itemId, seo_approval_title: 'Báo cáo tuần' },
        };
      }
      return { status: 'error', error: code, output: body };
    }
  }

  private async caps(): Promise<BudgetCap[]> {
    const rows = await this.engine.listCaps();
    return rows.map((row) => ({
      scope: String(row.scope) as BudgetCap['scope'],
      scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
      provider: String(row.provider) as BudgetProvider,
      dailyCapUsd: row.daily_cap_usd == null ? null : Number(row.daily_cap_usd),
      monthlyCapUsd: row.monthly_cap_usd == null ? null : Number(row.monthly_cap_usd),
      active: row.active !== false,
    }));
  }

}

function emptyStore(loaded: Record<string, unknown> | null): SeoWorkStore {
  const seeds = (loaded?.seeds as Array<Record<string, unknown>>) || [];
  const prompts = (loaded?.prompts as Array<Record<string, unknown>>) || [];
  const pages = (loaded?.pages as Array<Record<string, unknown>>) || [];
  const entity = loaded?.entity as Record<string, unknown> | null;
  return {
    pages: pages.map((page) => ({
      url: String(page.url),
      title: page.title ? String(page.title) : undefined,
      h1: page.h1 ? String(page.h1) : undefined,
      excerpt: page.text_excerpt ? String(page.text_excerpt) : undefined,
      inlinks: Number(page.inlinks || 0),
      isOrphan: page.is_orphan === true,
    })),
    prompts: prompts.map((prompt) => ({ id: String(prompt.id), promptText: String(prompt.prompt_text) })),
    seeds: seeds.map((seed) => ({ keyword: String(seed.keyword), industry: seed.industry ? String(seed.industry) : null })),
    entity: entity ? {
      orgType: entity.org_type ? String(entity.org_type) : null,
      legalName: entity.legal_name ? String(entity.legal_name) : null,
      sameAs: (entity.same_as as string[]) || [],
      faq: (entity.faq as Array<{ q?: string; a?: string }>) || [],
      faqPageUrl: entity.faq_page_url ? String(entity.faq_page_url) : null,
    } : null,
    auditCodes: [],
    issues: [],
    ranks: [],
    geo: [],
    proposalsPending: 0,
    customerName: '',
    knownPages: pages.map((page) => String(page.url)),
  };
}

function proposalType(nodeType: string): string {
  if (nodeType === 'seo_schema_proposal') return 'schema_jsonld';
  if (nodeType === 'seo_content_brief') return 'content_brief';
  if (nodeType === 'seo_internal_links') return 'internal_links';
  if (nodeType === 'seo_weekly_report') return 'report';
  if (nodeType === 'seo_keyword_research') return 'keyword_cluster';
  if (nodeType === 'seo_rank_tracking') return 'rank';
  if (nodeType === 'seo_geo_visibility' || nodeType === 'seo_geo_onsite') return 'geo';
  return 'technical';
}
