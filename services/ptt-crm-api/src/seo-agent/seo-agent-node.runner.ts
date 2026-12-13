import { Injectable } from '@nestjs/common';
import { BudgetCap, BudgetProvider, evaluateBudget } from '../automation-engine/budget-guard.util';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoNodeExecutor, SeoNodeRunRequest, SeoNodeRunResult } from '../automation-engine/seo-node.port';
import { dispatchSeoHttp, SeoHttp } from './seo-http';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoEnv } from './seo-providers';
import { approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { emitSeoItems, refPrefix } from './seo-emit';
import { PERSISTED_NODE_TYPES, SeoPersist } from './seo-persist';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoResultsRepository } from './seo-results.repository';

@Injectable()
export class SeoAgentNodeRunner implements SeoNodeExecutor {
  constructor(
    private readonly seo: SeoAgentRepository,
    private readonly engine: AutomationEngineRepository,
    private readonly results: SeoResultsRepository,
  ) {}

  /** Production uses dispatchSeoHttp. Tests replace this so no paid call leaves the process. */
  http: SeoHttp = dispatchSeoHttp;

  /** Tests pass keys here. Production reads process.env at call time. */
  env: SeoEnv = process.env;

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
      sitemapHosts: (siteRow.sitemap_hosts as string[]) || [],
    } : null;
    const store = buildStore(loaded);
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
      env: this.env,
      http: this.http,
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
    if (result.status === 'ok' && site && PERSISTED_NODE_TYPES.has(request.nodeType)) {
      const payload = isPersist(result.output.persist) ? result.output.persist : null;
      await this.results.persist({
        siteId: site.id,
        executionId: request.execution.id || null,
        customerId: request.execution.customer_id,
        projectId: request.execution.project_id,
        nodeKey: request.nodeKey,
        runId: request.execution.id || 'run',
        payload,
        costs: result.costs,
      });
    } else if (result.status === 'ok' && result.costs.length && request.execution.id) {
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
      const workflowCode = workflowOf(request.nodeType);
      const knownCritical = (store.issues || []).filter((issue) => issue.severity === 'critical').map((issue) => `${issue.code}|${(issue as { url?: string }).url ?? ''}`);
      const emitted = emitSeoItems({
        workflowCode,
        domain: site.domain,
        previousScore: previousTechnicalScore(store),
        knownCritical,
      }, result.output);
      const ids: string[] = [];
      let briefId: string | null = null;
      for (const item of emitted) {
        if (item.kind === 'alert' && item.fingerprint) {
          const duplicate = await this.seo.openAlertExists(site.id, workflowCode, item.fingerprint);
          if (duplicate) continue;
        }
        const refN = await this.seo.nextRef();
        const prefix = refPrefix(item.proposalType);
        const itemId = await this.seo.insertItem({
          customerId: String(siteRow?.customer_id || request.execution.customer_id || ''),
          clientId: request.execution.client_id,
          projectId: request.execution.project_id,
          siteId: site.id,
          proposalType: item.proposalType,
          workflowCode,
          severity: item.severity,
          title: item.title,
          payload: { ...item.payload, fingerprint: item.fingerprint },
          evidence: { node: request.nodeType },
          expiresAt: itemExpiresAt(new Date(), hours),
          kind: item.kind,
          summary: item.summary,
          runId: request.execution.id || null,
          executionId: request.execution.id || null,
          parentItemId: item.parent === 'brief' ? briefId : null,
          externalRef: `${prefix}${refN}`,
        });
        if (item.proposalType === 'content_brief') briefId = itemId;
        ids.push(itemId);
      }
      result.output.seo_item_ids = ids;
      result.output.seo_item_id = ids[0] ?? null;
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

function isPersist(value: unknown): value is SeoPersist {
  return Boolean(value) && typeof value === 'object' && typeof (value as { kind?: unknown }).kind === 'string';
}

function text(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value);
}

function buildStore(loaded: Record<string, unknown> | null): SeoWorkStore {
  const seeds = (loaded?.seeds as Array<Record<string, unknown>>) || [];
  const prompts = (loaded?.prompts as Array<Record<string, unknown>>) || [];
  const pages = (loaded?.pages as Array<Record<string, unknown>>) || [];
  const entity = loaded?.entity as Record<string, unknown> | null;
  const rankRows = (loaded?.ranks as Array<Record<string, unknown>>) || [];
  const byKeyword = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rankRows) {
    const key = String(row.tracked_id || row.keyword);
    const list = byKeyword.get(key) || [];
    list.push(row);
    byKeyword.set(key, list);
  }
  const ranks = [...byKeyword.values()].map((rows) => ({
    keyword: String(rows[0].keyword),
    rank: rows[0].rank_absolute == null ? null : Number(rows[0].rank_absolute),
    previous: rows[1]?.rank_absolute == null ? null : Number(rows[1].rank_absolute),
  }));
  const geoRows = (loaded?.geo as Array<Record<string, unknown>>) || [];
  const gscDaily = (loaded?.gscDaily as Array<Record<string, unknown>>) || [];
  const pageMetrics = (loaded?.pageMetrics as Array<Record<string, unknown>>) || [];
  const rankKeywords = (loaded?.rankKeywords as Array<Record<string, unknown>>) || [];
  const clusters = (loaded?.clusters as Array<Record<string, unknown>>) || [];
  return {
    pages: pages.map((page) => ({
      url: String(page.url),
      title: page.title ? String(page.title) : undefined,
      h1: page.h1 ? String(page.h1) : undefined,
      excerpt: page.text_excerpt ? String(page.text_excerpt) : undefined,
      textExcerpt: page.text_excerpt ? String(page.text_excerpt) : undefined,
      inlinks: Number(page.inlinks || 0),
      isOrphan: page.is_orphan === true,
      isKey: page.is_key === true,
    })),
    prompts: prompts.map((prompt) => ({ id: String(prompt.id), promptText: String(prompt.prompt_text) })),
    seeds: seeds.map((seed) => ({ keyword: String(seed.keyword), industry: seed.industry ? String(seed.industry) : null })),
    entity: entity ? {
      orgType: text(entity.org_type),
      legalName: text(entity.legal_name),
      alternateNames: (entity.alternate_names as string[]) || [],
      logoUrl: text(entity.logo_url),
      description: text(entity.description),
      telephone: text(entity.telephone),
      email: text(entity.email),
      streetAddress: text(entity.street_address),
      addressLocality: text(entity.address_locality),
      addressRegion: text(entity.address_region),
      postalCode: text(entity.postal_code),
      addressCountry: text(entity.address_country),
      sameAs: (entity.same_as as string[]) || [],
      faq: (entity.faq as Array<{ q?: string; a?: string }>) || [],
      faqPageUrl: text(entity.faq_page_url),
    } : null,
    auditCodes: ((loaded?.auditCodes as string[]) || []).map(String),
    issues: ((loaded?.issues as Array<Record<string, unknown>>) || []).map((issue) => ({
      severity: String(issue.severity),
      code: String(issue.code),
      message: String(issue.message),
      url: issue.url ? String(issue.url) : '',
    })),
    ranks,
    geo: geoRows.map((row) => ({
      engine: String(row.engine),
      mentioned: row.brand_mentioned === true,
      cited: row.own_domain_cited === true,
    })),
    proposalsPending: Number(loaded?.proposalsPending || 0),
    customerName: loaded?.customerName ? String(loaded.customerName) : '',
    knownPages: pages.map((page) => String(page.url)),
    gscDaily: gscDaily.map((row) => ({
      day: String(row.day).slice(0, 10),
      clicks: Number(row.clicks || 0),
      impressions: Number(row.impressions || 0),
      ctr: row.ctr == null ? null : Number(row.ctr),
      position: row.position == null ? null : Number(row.position),
    })),
    pageMetrics: pageMetrics.map((row) => ({
      url: String(row.url),
      perfScore: row.perf_score == null ? null : Number(row.perf_score),
      lcpMs: row.lcp_ms == null ? null : Number(row.lcp_ms),
      cls: row.cls == null ? null : Number(row.cls),
      cruxAvailable: row.crux_available === true,
    })),
    rankKeywords: rankKeywords.map((row) => ({
      id: String(row.id),
      keyword: String(row.keyword),
      targetUrl: text(row.target_url),
      device: String(row.device || 'desktop'),
      depth: Number(row.depth || 30),
      locationCode: Number(row.location_code || 2704),
      languageCode: String(row.language_code || 'vi'),
    })),
    clusters: clusters.map((row) => ({
      id: String(row.id),
      clusterKey: String(row.cluster_key),
      label: String(row.label),
      mainKeyword: String(row.main_keyword),
      intent: text(row.intent),
      keywords: row.keywords,
      targetUrl: text(row.target_url),
      status: String(row.status),
      priorityScore: row.priority_score == null ? null : Number(row.priority_score),
    })),
    ledgerSpendWeekUsd: Number(loaded?.ledgerSpendWeek || 0),
    technicalScore: loaded?.technicalScore == null || loaded.technicalScore === '' ? null : Number(loaded.technicalScore),
  };
}

function workflowOf(nodeType: string): string {
  const map: Record<string, string> = {
    seo_site_crawl: 'WF01',
    seo_pagespeed: 'WF02',
    seo_onpage_audit: 'WF03',
    seo_gsc_pull: 'WF04',
    seo_geo_visibility: 'WF05',
    seo_geo_onsite: 'WF06',
    seo_weekly_report: 'WF08',
    seo_content_brief: 'WF11',
    seo_keyword_research: 'WF12',
    seo_schema_proposal: 'WF13',
    seo_internal_links: 'WF14',
    seo_rank_tracking: 'WF15',
  };
  return map[nodeType] || 'WF01';
}

function previousTechnicalScore(store: SeoWorkStore): number | null {
  const raw = (store as SeoWorkStore & { technicalScore?: number | null }).technicalScore;
  return raw == null ? null : Number(raw);
}
