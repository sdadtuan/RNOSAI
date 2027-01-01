import { Injectable, Optional } from '@nestjs/common';
import { BudgetCap, BudgetProvider } from '../automation-engine/budget-guard.util';
import { pagespeedReserveCount, requiredProviders, SEO_ESTIMATE_USD } from './seo-providers';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoNodeExecutor, SeoNodeRunRequest, SeoNodeRunResult } from '../automation-engine/seo-node.port';
import { dispatchSeoHttp, SeoHttp } from './seo-http';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoEnv } from './seo-providers';
import { approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { emitSeoItems, refPrefix } from './seo-emit';
import { PERSISTED_NODE_TYPES, SeoPersist } from './seo-persist';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';
import { previousSaigonIsoWeek } from './seo-report.util';
import { evaluateSeoAiBudget, seoAiBudgetAlertTitle, seoAiBudgetMessage } from './seo-ai-budget';
import { translateSeoJobError } from './seo-serp-fallback';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoResultsRepository } from './seo-results.repository';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { seoCompetitorEnabled, seoGscIndexEnabled } from './seo-report-flags';
import { SeoBacklinksService } from './seo-backlinks.service';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';
import { SeoTrendsService } from './seo-trends.service';
import { seoTrendsEnabled } from './seo-report-flags';
import { SeoGscAiService } from './seo-gsc-ai.service';
import { seoGscAiEnabled } from './seo-report-flags';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { seoAiOverviewEnabled } from './seo-report-flags';
import { saigonDate } from './seo-gsc';
import { previousSeoReportPeriod } from './seo-report-period';

@Injectable()
export class SeoAgentNodeRunner implements SeoNodeExecutor {
  constructor(
    private readonly seo: SeoAgentRepository,
    private readonly engine: AutomationEngineRepository,
    private readonly results: SeoResultsRepository,
    private readonly links?: SeoLinkRepository,
    @Optional() private readonly reports?: SeoAgentService,
    @Optional() private readonly indexing?: SeoGscIndexService,
    @Optional() private readonly backlinks?: SeoBacklinksService,
    @Optional() private readonly competitorMetrics?: SeoCompetitorMetricsService,
    @Optional() private readonly trends?: SeoTrendsService,
    @Optional() private readonly gscAi?: SeoGscAiService,
    @Optional() private readonly aiOverview?: SeoAiOverviewService,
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
      urlPattern: siteRow.url_pattern ? String(siteRow.url_pattern) : null,
      sitemapHosts: (siteRow.sitemap_hosts as string[]) || [],
    } : null;
    if (request.nodeType === 'seo_weekly_report' && this.reports) {
      return this.runWeeklyReport(request, site, siteRow ?? null);
    }
    if (request.nodeType === 'seo_index_coverage') {
      if (!seoGscIndexEnabled()) {
        return { status: 'error', error: 'seo_gsc_index_disabled', output: { flag: 'SEO_GSC_INDEX_ENABLED' } };
      }
      if (!this.indexing) return { status: 'error', error: 'seo_gsc_index_unavailable', output: {} };
      const customerId = String(request.execution.customer_id ?? siteRow?.customer_id ?? '');
      const period = String(request.config.period ?? saigonDate(new Date()).slice(0, 7));
      const ran = await this.indexing.runJob({ customerId, period, env: this.env, http: this.http });
      return {
        status: ran.status === 'ok' || ran.status === 'vượt hạn mức' ? 'ok' : 'error',
        error: ran.status === 'ok' || ran.status === 'vượt hạn mức' ? undefined : ran.reason,
        output: { ...ran },
      };
    }
    if (request.nodeType === 'seo_competitor_links') {
      if (!seoCompetitorEnabled()) {
        return { status: 'error', error: 'seo_competitor_disabled', output: { flag: 'SEO_COMPETITOR_ENABLED' } };
      }
      if (!this.backlinks) return { status: 'error', error: 'seo_competitor_unavailable', output: {} };
      const customerId = String(request.execution.customer_id ?? siteRow?.customer_id ?? '');
      const period = String(request.config.period ?? previousSeoReportPeriod());
      const caps = await this.caps();
      const budget = async (costUsd: number) => {
        if (!this.links || !request.execution.id) return { allow: true };
        const hold = await this.links.reserve({
          executionId: request.execution.id,
          nodeKey: request.nodeKey,
          provider: 'dataforseo' as const,
          costUsd,
          customerId: request.execution.customer_id,
          projectId: request.execution.project_id,
          caps,
        });
        if (hold.ledgerId && hold.allow) await this.links.settle(hold.ledgerId, costUsd);
        else if (hold.ledgerId) await this.links.release(hold.ledgerId);
        return { allow: hold.allow, reason: hold.reason };
      };
      const ran = await this.backlinks.runJob({ customerId, period, env: this.env, http: this.http, budget });
      const metrics = this.competitorMetrics
        ? await this.competitorMetrics.runJob({ customerId, period, env: this.env, http: this.http, budget })
        : null;
      const status = metrics?.status ?? ran.status;
      return {
        status: status === 'ok' || status === 'vượt ngân sách' ? 'ok' : 'error',
        error: status === 'ok' || status === 'vượt ngân sách' ? undefined : (metrics?.reason ?? ran.reason),
        output: { backlinks: ran, metrics },
      };
    }
    if (request.nodeType === 'seo_trends') {
      if (!seoTrendsEnabled()) return { status: 'error', error: 'seo_trends_disabled', output: { flag: 'SEO_TRENDS_ENABLED' } };
      if (!this.trends) return { status: 'error', error: 'seo_trends_unavailable', output: {} };
      const customerId = String(request.execution.customer_id ?? siteRow?.customer_id ?? '');
      const period = String(request.config.period ?? previousSeoReportPeriod());
      const keywords = Array.isArray(request.config.keywords) ? request.config.keywords.map((item) => String(item)) : [];
      const caps = await this.caps();
      const ran = await this.trends.runJob({
        customerId,
        period,
        keywords,
        compareLabel: request.config.compare_period_label ? String(request.config.compare_period_label) : undefined,
        env: this.env,
        http: this.http,
        budget: async (costUsd) => {
          if (!this.links || !request.execution.id) return { allow: true };
          const hold = await this.links.reserve({
            executionId: request.execution.id, nodeKey: request.nodeKey, provider: 'dataforseo', costUsd,
            customerId: request.execution.customer_id, projectId: request.execution.project_id, caps,
          });
          if (hold.ledgerId && hold.allow) await this.links.settle(hold.ledgerId, costUsd);
          else if (hold.ledgerId) await this.links.release(hold.ledgerId);
          return { allow: hold.allow, reason: hold.reason };
        },
      });
      return { status: ran.status === 'ok' || ran.status === 'vượt ngân sách' ? 'ok' : 'error', error: ran.status === 'ok' || ran.status === 'vượt ngân sách' ? undefined : ran.reason, output: { ...ran } };
    }
    if (request.nodeType === 'seo_gsc_ai_pull') {
      if (!seoGscAiEnabled()) return { status: 'error', error: 'seo_gsc_ai_disabled', output: { flag: 'SEO_GSC_AI_ENABLED' } };
      if (!this.gscAi) return { status: 'error', error: 'seo_gsc_ai_unavailable', output: {} };
      const customerId = String(request.execution.customer_id ?? siteRow?.customer_id ?? '');
      const period = String(request.config.period ?? previousSeoReportPeriod());
      const ran = await this.gscAi.runJob({ customerId, period, env: this.env, http: this.http });
      return {
        status: ran.status === 'ok' || ran.status === 'chưa đồng bộ' ? 'ok' : 'error',
        error: ran.status === 'ok' || ran.status === 'chưa đồng bộ' ? undefined : ran.reason,
        output: { ...ran },
      };
    }
    if (request.nodeType === 'seo_ai_overview_check') {
      if (!seoAiOverviewEnabled()) return { status: 'error', error: 'seo_ai_overview_disabled', output: { flag: 'SEO_AI_OVERVIEW_ENABLED' } };
      if (!this.aiOverview) return { status: 'error', error: 'seo_ai_overview_unavailable', output: {} };
      const customerId = String(request.execution.customer_id ?? siteRow?.customer_id ?? '');
      const period = String(request.config.period ?? previousSeoReportPeriod());
      const caps = await this.caps();
      const ran = await this.aiOverview.runJob({
        customerId,
        period,
        env: this.env,
        http: this.http,
        budget: async (costUsd) => {
          if (!this.links || !request.execution.id) return { allow: true };
          const hold = await this.links.reserve({
            executionId: request.execution.id, nodeKey: request.nodeKey, provider: 'dataforseo', costUsd,
            customerId: request.execution.customer_id, projectId: request.execution.project_id, caps,
          });
          if (hold.ledgerId && hold.allow) await this.links.settle(hold.ledgerId, costUsd);
          else if (hold.ledgerId) await this.links.release(hold.ledgerId);
          return { allow: hold.allow, reason: hold.reason };
        },
      });
      return {
        status: ran.status === 'ok' || ran.status === 'vượt ngân sách' || ran.status === 'chưa đồng bộ' ? 'ok' : 'error',
        error: ran.status === 'ok' || ran.status === 'vượt ngân sách' || ran.status === 'chưa đồng bộ' ? undefined : ran.reason,
        output: { ...ran },
      };
    }
    const store = buildStore(loaded);
    const caps = await this.caps();
    const reserved: Array<{ id: string; provider: BudgetProvider }> = [];
    const providers = providersFor(request.nodeType, request.config, this.env);
    const skipped = new Set<BudgetProvider>();
    let deniedReason = 'waiting_budget';
    for (const provider of providers) {
      const rawEstimate = request.config.estimated_cost_usd;
      const fallback = Number(SEO_ESTIMATE_USD[provider] ?? 0);
      const parsedEstimate = rawEstimate == null || rawEstimate === '' ? fallback : Number(rawEstimate);
      let estimate = Number.isFinite(parsedEstimate) && parsedEstimate > 0 ? parsedEstimate : fallback;
      if (request.nodeType === 'seo_geo_visibility' && provider === 'openai') estimate = Math.max(estimate, fallback);
      if (!this.links || !request.execution.id) break;
      if (provider === 'openai') {
        const spend = typeof this.links.openaiSpend === 'function' ? await this.links.openaiSpend() : { dailyUsd: 0, monthlyUsd: 0 };
        const seoBudget = evaluateSeoAiBudget({ monthlyUsd: spend.monthlyUsd, dailyUsd: spend.dailyUsd, nextCostUsd: estimate, env: this.env });
        await this.emitSeoBudgetAlerts(site, siteRow, request, seoBudget);
        if (!seoBudget.allow) {
          for (const row of reserved) await this.links.release(row.id);
          if (site) await this.budgetAlert(site, siteRow, request, seoAiBudgetMessage(seoBudget), `seo-ai-monthly-cap|${vnDay()}`);
          return { status: 'waiting_budget', error: seoAiBudgetMessage(seoBudget), output: { provider, reason: 'monthly_cap', message_vi: seoAiBudgetMessage(seoBudget) } };
        }
      }
      const hold = await this.links.reserve({
        executionId: request.execution.id,
        nodeKey: request.nodeKey,
        provider,
        costUsd: estimate,
        customerId: request.execution.customer_id,
        projectId: request.execution.project_id,
        caps,
      });
      if (!hold.allow) {
        if (request.nodeType === 'seo_geo_visibility') {
          skipped.add(provider);
          deniedReason = hold.reason ?? 'waiting_budget';
          if (site) await this.budgetAlert(site, siteRow, request, `waiting_budget: ${provider}`, `budget-wait|${provider}`);
          continue;
        }
        for (const row of reserved) await this.links.release(row.id);
        if (site) await this.budgetAlert(site, siteRow, request, `waiting_budget: ${provider}`, `budget-wait|${provider}`);
        return { status: 'waiting_budget', error: hold.reason ?? 'waiting_budget', output: { provider, reason: hold.reason } };
      }
      if (hold.ledgerId) reserved.push({ id: hold.ledgerId, provider });
      if (hold.warn && site) await this.budgetAlert(site, siteRow, request, `Ngân sách đạt 80% ${provider}`, `budget-80|${provider}|${vnDay()}`);
    }
    if (request.nodeType === 'seo_geo_visibility' && providers.length && skipped.size === providers.length) {
      const provider = providers[0];
      return { status: 'waiting_budget', error: deniedReason, output: { provider, reason: deniedReason } };
    }
    if (skipped.size) {
      request.config = { ...request.config, engines: providers.filter((provider) => !skipped.has(provider)) };
    }
    const gateSeen = new Set<string>();
    const result = await executeSeoNode({
      nodeType: request.nodeType,
      config: request.config,
      site,
      store,
      env: this.env,
      http: this.http,
      budget: async (provider, costUsd) => {
        if (!this.links || !request.execution.id) return { allow: true, warn: false };
        if (!gateSeen.has(provider) && reserved.some((row) => row.provider === provider)) {
          gateSeen.add(provider);
          return { allow: true, warn: false };
        }
        gateSeen.add(provider);
        const hold = await this.links.reserve({
          executionId: request.execution.id,
          nodeKey: request.nodeKey,
          provider,
          costUsd,
          customerId: request.execution.customer_id,
          projectId: request.execution.project_id,
          caps,
        });
        if (hold.ledgerId) reserved.push({ id: hold.ledgerId, provider });
        const reason = hold.reason === 'monthly' || hold.reason === 'unconfigured' ? hold.reason : 'daily';
        if (!hold.allow) {
          if (site) await this.budgetAlert(site, siteRow, request, `waiting_budget: ${provider}`, `budget-wait|${provider}`);
          return { allow: false as const, reason, tier: 'global' as const };
        }
        if (hold.warn && site) await this.budgetAlert(site, siteRow, request, `Ngân sách đạt 80% ${provider}`, `budget-80|${provider}|${vnDay()}`);
        return { allow: true, warn: hold.warn };
      },
    });
    if (this.links) {
      if (result.status === 'ok' || result.status === 'waiting_budget') {
        const settled = new Set<string>();
        for (const row of reserved) {
          if (settled.has(row.provider)) {
            await this.links.settle(row.id, 0);
            continue;
          }
          const actual = result.costs.filter((cost) => cost.provider === row.provider).reduce((sum, cost) => sum + (Number(cost.costUsd) || 0), 0);
          await this.links.settle(row.id, actual);
          settled.add(row.provider);
        }
        for (const cost of result.costs) {
          if (cost.costUsd <= 0 || settled.has(cost.provider) || !request.execution.id) continue;
          await this.links.recordFinal({
            executionId: request.execution.id,
            nodeKey: request.nodeKey,
            provider: cost.provider,
            costUsd: cost.costUsd,
            customerId: request.execution.customer_id,
            projectId: request.execution.project_id,
          });
          settled.add(cost.provider);
        }
      } else if (result.status === 'error' && request.execution.id) {
        try {
          await this.recordSpent(request, result.costs);
        } finally {
          for (const row of reserved) await this.links.release(row.id);
        }
      } else {
        for (const row of reserved) await this.links.release(row.id);
      }
    }
    const keepPartial = result.status === 'ok' || (result.status === 'waiting_budget' && Boolean(result.output.persist));
    if (keepPartial && site && PERSISTED_NODE_TYPES.has(request.nodeType)) {
      const payload = isPersist(result.output.persist) ? result.output.persist : null;
      try {
        await this.results.persist({
          siteId: site.id,
          executionId: request.execution.id || null,
          customerId: request.execution.customer_id,
          projectId: request.execution.project_id,
          nodeKey: request.nodeKey,
          runId: request.execution.id || 'run',
          payload,
          costs: this.links ? [] : result.costs,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'persist_failed';
        return { status: 'error', error: translateSeoJobError(message), output: { error_code: message, message_vi: translateSeoJobError(message) } };
      }
    } else if (result.status === 'ok' && result.costs.length && request.execution.id && !this.links) {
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
    const proposalIds: string[] = [];
    const workflowCode = workflowOf(request.nodeType);
    if ((result.status === 'ok' || result.status === 'waiting_budget') && site && workflowCode) {
      const hours = approvalTtlHours(await this.seo.approvalTtlHours());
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
          const duplicate = this.links
            ? await this.links.alertExists(site.id, item.fingerprint)
            : await this.seo.openAlertExists(site.id, workflowCode, item.fingerprint);
          if (duplicate) continue;
        }
        const refN = await this.seo.nextRef();
        const prefix = refPrefix(item.proposalType);
        const parentItemId = item.parent === 'brief' ? briefId : null;
        const linked: { itemId: string; approvalId: string | null } = this.links
          ? await this.links.insertLinkedItem({
            customerId: String(siteRow?.customer_id || request.execution.customer_id || ''),
            clientId: request.execution.client_id,
            projectId: request.execution.project_id,
            siteId: site.id,
            proposalType: item.proposalType,
            workflowCode,
            severity: item.severity,
            title: item.title,
            summary: item.summary,
            payload: { ...item.payload, fingerprint: item.fingerprint },
            evidence: { node: request.nodeType },
            expiresAt: item.kind === 'alert' ? null : itemExpiresAt(new Date(), hours),
            kind: item.kind,
            runId: request.execution.id || null,
            executionId: request.execution.id || null,
            parentItemId,
            externalRef: `${prefix}${refN}`,
            nodeKey: request.nodeKey,
          })
          : { itemId: await this.seo.insertItem({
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
            parentItemId,
            externalRef: `${prefix}${refN}`,
          }), approvalId: null };
        if (item.proposalType === 'content_brief') briefId = linked.itemId;
        if (item.kind === 'proposal' || item.kind === 'report') proposalIds.push(linked.itemId);
        ids.push(linked.itemId);
      }
      result.output.seo_item_ids = ids;
      result.output.seo_item_id = proposalIds[0] ?? null;
    }
    return {
      status: result.status,
      error: result.error,
      output: result.output,
      contextPatch: result.status === 'ok' ? {
        seo_item_id: result.output.seo_item_id,
        seo_proposal_ids: proposalIds,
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
        executionId: request.execution.id || null,
      }, { restricted: false, allowedClientIds: [] });
      return {
        status: 'ok',
        output: { report_id: created.id, seo_item_id: created.item_id, seo_approval_title: 'Báo cáo tuần' },
        // The approval node links this item to its approval through seo_proposal_ids (batch 4).
        contextPatch: { seo_item_id: created.item_id, seo_proposal_ids: [created.item_id], report_id: created.id, seo_approval_title: 'Báo cáo tuần' },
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

  private async emitSeoBudgetAlerts(
    site: SeoSiteContext | null,
    siteRow: Record<string, unknown> | null | undefined,
    request: SeoNodeRunRequest,
    decision: ReturnType<typeof evaluateSeoAiBudget>,
  ): Promise<void> {
    if (!this.links || !site) return;
    const day = vnDay();
    const month = day.slice(0, 7);
    for (const alert of decision.alerts) {
      const periodKind = alert === 'daily_5' ? 'day' : 'month';
      const periodKey = alert === 'daily_5' ? day : month;
      const first = typeof this.links.recordAiBudgetEvent === 'function'
        ? await this.links.recordAiBudgetEvent({ periodKind, periodKey, threshold: alert, spendUsd: alert === 'daily_5' ? decision.dailyUsd : decision.monthlyUsd })
        : true;
      if (!first) continue;
      await this.budgetAlert(site, siteRow, request, seoAiBudgetAlertTitle(alert, decision.monthlyCapUsd, decision.dailyAlertUsd), `seo-ai-budget|${alert}|${periodKey}`);
    }
  }

  private async budgetAlert(site: SeoSiteContext, siteRow: Record<string, unknown> | null | undefined, request: SeoNodeRunRequest, title: string, fingerprint: string): Promise<void> {
    if (!this.links) return;
    if (await this.links.alertExists(site.id, fingerprint)) return;
    const refN = await this.seo.nextRef();
    await this.links.insertLinkedItem({
      customerId: String(siteRow?.customer_id || request.execution.customer_id || ''),
      clientId: request.execution.client_id,
      projectId: request.execution.project_id,
      siteId: site.id,
      proposalType: 'alert',
      workflowCode: 'WF09',
      severity: 'high',
      title,
      summary: title,
      payload: { detail: title, fingerprint },
      evidence: { node: request.nodeType },
      expiresAt: null,
      kind: 'alert',
      runId: request.execution.id || null,
      executionId: request.execution.id || null,
      parentItemId: null,
      externalRef: `alert:${refN}`,
      nodeKey: request.nodeKey,
    });
  }

  /** A failed node still spent money. Record that before the reserve is released. */
  private async recordSpent(request: SeoNodeRunRequest, costs: Array<{ provider: BudgetProvider; costUsd: number }>): Promise<void> {
    if (!this.links || !request.execution.id) return;
    const spent = new Map<string, number>();
    for (const cost of costs) {
      const amount = Number(cost.costUsd) || 0;
      if (amount <= 0) continue;
      spent.set(cost.provider, (spent.get(cost.provider) || 0) + amount);
    }
    for (const [provider, costUsd] of spent) {
      await this.links.recordFinal({
        executionId: request.execution.id,
        nodeKey: request.nodeKey,
        provider,
        costUsd,
        customerId: request.execution.customer_id,
        projectId: request.execution.project_id,
      });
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
      metaDesc: page.meta_desc ? String(page.meta_desc) : undefined,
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
    gscQueries: ((loaded?.gscQueries as Array<Record<string, unknown>>) || []).map((row) => ({
      query: String(row.query),
      impressions: Number(row.impressions || 0),
      page: row.page ? String(row.page) : null,
    })),
    freshKeywords: ((loaded?.freshKeywords as Array<Record<string, unknown>>) || []).map((row) => String(row.keyword)),
    cachedMetrics: ((loaded?.freshKeywords as Array<Record<string, unknown>>) || []).map((row) => ({
      keyword: String(row.keyword),
      searchVolume: row.search_volume == null || row.search_volume === '' ? null : Number(row.search_volume),
      keywordDifficulty: row.keyword_difficulty == null || row.keyword_difficulty === '' ? null : Number(row.keyword_difficulty),
    })),
    cachedEmbeddings: ((loaded?.cachedEmbeddings as Array<Record<string, unknown>>) || []).map((row) => ({
      refKey: String(row.ref_key),
      embedding: Array.isArray(row.embedding) ? row.embedding.map(Number) : [],
      contentHash: row.content_hash ? String(row.content_hash) : null,
    })),
    measuredToday: ((loaded?.measuredToday as Array<Record<string, unknown>>) || []).map((row) => String(row.keyword)),
  };
}

function providersFor(nodeType: string, config: Record<string, unknown>, env: NodeJS.ProcessEnv): BudgetProvider[] {
  const providers = requiredProviders(nodeType, config);
  if (nodeType === 'seo_pagespeed' && pagespeedReserveCount(env) === 2) return ['pagespeed', 'pagespeed'];
  return providers;
}

function vnDay(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function seoWorkflowCode(nodeType: string): string | null {
  return workflowOf(nodeType);
}

function workflowOf(nodeType: string): string | null {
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
    seo_gsc_ai_pull: 'WF21',
    seo_ai_overview_check: 'WF18',
  };
  return map[nodeType] ?? null;
}

function previousTechnicalScore(store: SeoWorkStore): number | null {
  const raw = (store as SeoWorkStore & { technicalScore?: number | null }).technicalScore;
  return raw == null ? null : Number(raw);
}
