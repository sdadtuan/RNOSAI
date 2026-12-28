import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { normalizeSiteDomain } from '../seo-agent/seo-onboarding.util';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { OPEN_CRITICAL_SQL } from '../seo-common/seo-open-critical';
import {
  SeoClientSettings,
  SeoClientTaskServiceRow,
  SeoClientTaskTechnicalRow,
  SeoClientTasksResponse,
  SeoClientSiteIdentity,
  SeoClientSiteUpdateBody,
  SeoClientWorkspaceResponse,
  SeoCriticalIssueRow,
  SeoGscTrendPoint,
  SeoHubAlert,
  SeoHubClientRow,
  SeoHubResponse,
  SeoHubSummaryBlock,
  SeoIntegrationPublicStatus,
  SeoSettingsUpdateBody,
  SeoSyncRunRow,
  SEO_AEO_SERVICE_SLUGS,
} from './seo-admin.types';
import {
  collectSeoCustomerIds,
  resolveSeoClientIdentity,
  type SeoAgentSiteIdentity,
  type SeoProjectIdentity,
  type SeoSettingsIdentity,
} from './seo-client-identity';

const SCHEMA = 'seo_aeo';

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (raw == null) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function integrationPublic(gscOrGa4: Record<string, unknown>): SeoIntegrationPublicStatus {
  const connected = Boolean(gscOrGa4.refresh_token_encrypted || gscOrGa4.refresh_token);
  return {
    connected,
    site_url: String(gscOrGa4.site_url ?? ''),
    property_id: String(gscOrGa4.property_id ?? ''),
    status: String(gscOrGa4.status ?? (connected ? 'connected' : 'disconnected')),
    connected_at: gscOrGa4.connected_at != null ? String(gscOrGa4.connected_at) : null,
    last_sync_at: gscOrGa4.last_sync_at != null ? String(gscOrGa4.last_sync_at) : null,
    last_sync_status: gscOrGa4.last_sync_status != null ? String(gscOrGa4.last_sync_status) : null,
  };
}

function parseJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (raw == null) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function computeOrganicGrowthPct(trend: SeoGscTrendPoint[]): number {
  if (trend.length < 2) return 0;
  const half = Math.max(1, Math.floor(trend.length / 2));
  const prevClicks = trend.slice(0, half).reduce((s, p) => s + p.clicks, 0);
  const recentClicks = trend.slice(half).reduce((s, p) => s + p.clicks, 0);
  if (prevClicks <= 0) return 0;
  return Math.round((1000 * (recentClicks - prevClicks)) / prevClicks) / 10;
}

function healthTier(score: number): 'good' | 'warn' | 'bad' {
  if (score >= 75) return 'good';
  if (score >= 50) return 'warn';
  return 'bad';
}

function computeHealthScore(params: {
  settingsOk: boolean;
  aeoCoveragePct: number;
  aeoQueries: number;
  criticalIssues: number;
  contentOverdue: number;
}): number {
  let score = 50;
  if (params.settingsOk) score += 15;
  else score -= 20;
  if (params.aeoQueries > 0) score += Math.min(25, Math.floor(params.aeoCoveragePct * 0.25));
  else score += 10;
  score -= Math.min(30, params.criticalIssues * 10);
  score -= Math.min(15, params.contentOverdue * 3);
  return Math.max(0, Math.min(100, score));
}

type SeoAdminQuery = {
  query: <T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: T[] }>;
};

@Injectable()
export class SeoAdminRepository implements OnModuleDestroy {
  private pool: Pool | null = null;
  private executor: SeoAdminQuery | null = null;

  constructor(private readonly config: AppConfigService) {}

  useQueryExecutor(executor: {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  }): void {
    this.executor = executor as SeoAdminQuery;
  }

  private get db(): SeoAdminQuery {
    if (this.executor) return this.executor;
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl });
    }
    return this.pool as unknown as SeoAdminQuery;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async hubSummary(params: {
    customerId?: number;
    days: number;
    market?: string;
  }): Promise<SeoHubResponse> {
    const sources = await this.loadSeoIdentitySources();
    const customerIds = collectSeoCustomerIds(sources);

    const clients: SeoHubClientRow[] = [];
    for (const customerId of customerIds) {
      if (params.customerId != null && customerId !== params.customerId) continue;
      const identity = resolveSeoClientIdentity({
        customerId,
        settings: sources.settings.find((row) => row.customer_id === customerId) ?? null,
        sites: sources.sites,
        projects: sources.projects,
        crmName: sources.crmNames.get(customerId) ?? '',
      });
      if (params.market) {
        const m = params.market.toUpperCase();
        if (!identity.markets.some((x) => x.toUpperCase() === m)) continue;
      }
      const settingsOk = identity.settings_ok;
      const [aeo, critical, overdue, projects, initiatives] = await Promise.all([
        this.aeoTotals(customerId),
        this.criticalCount(customerId),
        this.contentOverdue(customerId),
        this.activeProjects(customerId),
        this.activeInitiatives(customerId),
      ]);
      const coverage =
        aeo.total > 0 ? Math.round((1000 * aeo.visible) / aeo.total) / 10 : 0;
      const health = computeHealthScore({
        settingsOk,
        aeoCoveragePct: coverage,
        aeoQueries: aeo.total,
        criticalIssues: critical,
        contentOverdue: overdue,
      });
      clients.push({
        customer_id: customerId,
        customer_name: identity.customer_name,
        customer_company: identity.industry || '—',
        settings_ok: settingsOk,
        domains: identity.domains,
        markets: identity.markets,
        contract_tier: identity.contract_tier,
        active_projects: projects,
        active_initiatives: initiatives,
        aeo_queries: aeo.total,
        aeo_visible: aeo.visible,
        aeo_coverage_pct: coverage,
        critical_issues: critical,
        content_overdue: overdue,
        health_score: health,
        health_tier: healthTier(health),
      });
    }

    const cidFilter =
      params.customerId ?? (clients.length === 1 ? clients[0]?.customer_id : undefined);
    const trendDays = Math.min(Math.max(1, params.days), 90);

    const [openAlerts, failedSync, globalCritical, delivery, gscTotals, gscTrend, criticalIssues] =
      await Promise.all([
      this.openAlertsCount(params.customerId),
      this.failedSyncRuns(),
      this.criticalCount(params.customerId ?? null),
      this.contentDelivery(params.customerId),
      this.gscTotals(params.customerId, Math.min(params.days, 28)),
      this.gscDailyTrend(cidFilter, trendDays),
      this.listOpenCriticalIssues(cidFilter, 8),
    ]);

    const organicGrowth = computeOrganicGrowthPct(gscTrend);

    const summary: SeoHubSummaryBlock = {
      seo_clients: clients.length,
      active_lifecycles: clients.length,
      aeo_queries_total: clients.reduce((s, c) => s + c.aeo_queries, 0),
      aeo_visible_total: clients.reduce((s, c) => s + c.aeo_visible, 0),
      aeo_coverage_pct:
        clients.reduce((s, c) => s + c.aeo_queries, 0) > 0
          ? Math.round(
              (1000 * clients.reduce((s, c) => s + c.aeo_visible, 0)) /
                clients.reduce((s, c) => s + c.aeo_queries, 0),
            ) / 10
          : 0,
      settings_missing: clients.filter((c) => !c.settings_ok).length,
      active_initiatives: clients.reduce((s, c) => s + c.active_initiatives, 0),
      critical_issues: globalCritical,
      open_alerts: openAlerts,
      failed_sync_runs: failedSync,
      organic_growth_pct: organicGrowth,
      publish_sla_pct: Math.round(
        (1000 * delivery.published) /
          Math.max(1, delivery.published + delivery.overdue + delivery.in_review),
      ) / 10,
    };

    const alerts: SeoHubAlert[] = [];
    if (summary.settings_missing > 0) {
      alerts.push({
        severity: 'warn',
        message: `${summary.settings_missing} client SEO chưa cấu hình domain/industry.`,
        link: '/seo/clients',
        link_label: 'Xem client',
        customer_id: params.customerId ?? null,
      });
    }
    if (globalCritical > 0) {
      alerts.push({
        severity: 'danger',
        message: `${globalCritical} issue kỹ thuật critical đang mở.`,
        link: params.customerId
          ? `/seo/technical?customer_id=${params.customerId}`
          : criticalIssues.length === 1
            ? `/seo/technical?customer_id=${criticalIssues[0].customer_id}`
            : '/seo/technical',
        link_label: 'Technical Console',
        customer_id: params.customerId ?? (criticalIssues.length === 1 ? criticalIssues[0].customer_id : null),
      });
    }
    if (openAlerts > 0) {
      alerts.push({
        severity: 'warn',
        message: `${openAlerts} cảnh báo automation đang mở.`,
        link: params.customerId ? `/seo/automations?customer_id=${params.customerId}` : '/seo/automations',
        link_label: 'Automations',
        customer_id: params.customerId ?? null,
      });
    }
    for (const c of clients) {
      if (c.aeo_queries > 0 && c.aeo_coverage_pct < 50) {
        alerts.push({
          severity: 'warn',
          message: `AEO coverage thấp (${c.aeo_coverage_pct}%) — ${c.customer_name}.`,
          link: `/seo/clients/${c.customer_id}`,
          link_label: 'Mở client',
          customer_id: c.customer_id,
        });
      }
    }

    return {
      ok: true,
      summary,
      clients,
      alerts,
      executive: {
        gsc_totals: gscTotals,
        gsc_trend: gscTrend,
        content_delivery: delivery,
        critical_issues: criticalIssues,
        filters: {
          customer_id: params.customerId ?? null,
          days: params.days,
          market: params.market ?? null,
        },
      },
    };
  }

  private async aeoTotals(customerId: number): Promise<{ total: number; visible: number }> {
    const result = await this.db.query<{ total: string; visible: string }>(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN COALESCE(m.brand_visible, false) THEN 1 ELSE 0 END), 0) AS visible
       FROM ${SCHEMA}.seo_questions q
       LEFT JOIN LATERAL (
         SELECT brand_visible FROM ${SCHEMA}.seo_ai_mentions
         WHERE question_id = q.id ORDER BY id DESC LIMIT 1
       ) m ON true
       WHERE q.customer_id = $1 AND q.status = 'active'`,
      [customerId],
    );
    return {
      total: Number(result.rows[0]?.total ?? 0),
      visible: Number(result.rows[0]?.visible ?? 0),
    };
  }

  private async criticalCount(customerId: number | null): Promise<number> {
    const params: unknown[] = [];
    let sql = `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_technical_issues
               WHERE ${OPEN_CRITICAL_SQL}`;
    if (customerId != null) {
      sql += ' AND customer_id = $1';
      params.push(customerId);
    }
    const result = await this.db.query<{ c: string }>(sql, params);
    return Number(result.rows[0]?.c ?? 0);
  }

  private async contentOverdue(customerId: number): Promise<number> {
    const result = await this.db.query<{ c: string }>(
      `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_content
       WHERE customer_id = $1
         AND workflow_status NOT IN ('published', 'monitoring', 'archived')
         AND due_date IS NOT NULL
         AND due_date < CURRENT_DATE`,
      [customerId],
    );
    return Number(result.rows[0]?.c ?? 0);
  }

  private async activeProjects(customerId: number): Promise<number> {
    const result = await this.db.query<{ c: string }>(
      `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_projects
       WHERE customer_id = $1 AND status = 'active'`,
      [customerId],
    );
    return Number(result.rows[0]?.c ?? 0);
  }

  private async activeInitiatives(customerId: number): Promise<number> {
    const result = await this.db.query<{ c: string }>(
      `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_initiatives
       WHERE customer_id = $1 AND status IN ('planned', 'in_progress')`,
      [customerId],
    );
    return Number(result.rows[0]?.c ?? 0);
  }

  private async openAlertsCount(customerId?: number): Promise<number> {
    const values: unknown[] = [];
    let sql = `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_alerts WHERE status = 'open'`;
    if (customerId != null) {
      values.push(customerId);
      sql += ` AND customer_id = $1`;
    }
    const result = await this.db.query<{ c: string }>(sql, values);
    return Number(result.rows[0]?.c ?? 0);
  }

  private async failedSyncRuns(): Promise<number> {
    const result = await this.db.query<{ c: string }>(
      `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_sync_runs
       WHERE status IN ('failed', 'error')
         AND started_at >= NOW() - INTERVAL '7 days'`,
    );
    return Number(result.rows[0]?.c ?? 0);
  }

  private async contentDelivery(customerId?: number): Promise<Record<string, number>> {
    const params: unknown[] = [];
    let sql = `SELECT workflow_status, COUNT(*) AS c FROM ${SCHEMA}.seo_content
               WHERE workflow_status != 'archived'`;
    if (customerId != null) {
      sql += ' AND customer_id = $1';
      params.push(customerId);
    }
    sql += ' GROUP BY workflow_status';
    const result = await this.db.query<{ workflow_status: string; c: string }>(sql, params);
    const byStatus: Record<string, number> = {};
    for (const row of result.rows) {
      byStatus[row.workflow_status] = Number(row.c);
    }
    const inReview = ['seo_review', 'aeo_review', 'technical_review', 'client_review'].reduce(
      (s, st) => s + (byStatus[st] ?? 0),
      0,
    );
    const overdueResult = await this.db.query<{ c: string }>(
      customerId != null
        ? `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_content
           WHERE customer_id = $1
             AND workflow_status NOT IN ('published', 'monitoring', 'archived')
             AND due_date IS NOT NULL AND due_date < CURRENT_DATE`
        : `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_content
           WHERE workflow_status NOT IN ('published', 'monitoring', 'archived')
             AND due_date IS NOT NULL AND due_date < CURRENT_DATE`,
      customerId != null ? [customerId] : [],
    );
    return {
      in_writing: byStatus.in_writing ?? 0,
      in_review: inReview,
      overdue: Number(overdueResult.rows[0]?.c ?? 0),
      published: (byStatus.published ?? 0) + (byStatus.monitoring ?? 0),
    };
  }

  private async gscTotals(
    customerId: number | undefined,
    days: number,
  ): Promise<Record<string, unknown>> {
    const params: unknown[] = [Math.max(1, days)];
    let sql = `SELECT COALESCE(SUM(clicks), 0) AS clicks,
                      COALESCE(SUM(impressions), 0) AS impressions
               FROM ${SCHEMA}.seo_gsc_daily_stats
               WHERE stat_date >= CURRENT_DATE - ($1::int * INTERVAL '1 day')`;
    if (customerId != null) {
      sql += ' AND customer_id = $2';
      params.push(customerId);
    }
    const result = await this.db.query<{ clicks: string; impressions: string }>(sql, params);
    const clicks = Number(result.rows[0]?.clicks ?? 0);
    const impressions = Number(result.rows[0]?.impressions ?? 0);
    return {
      clicks,
      impressions,
      avg_ctr: impressions > 0 ? Math.round((clicks / impressions) * 10000) / 10000 : 0,
    };
  }

  async gscDailyTrend(customerId: number | undefined, days: number): Promise<SeoGscTrendPoint[]> {
    const params: unknown[] = [Math.max(1, days)];
    let sql = `SELECT stat_date::text AS date,
                      COALESCE(SUM(clicks), 0) AS clicks,
                      COALESCE(SUM(impressions), 0) AS impressions
               FROM ${SCHEMA}.seo_gsc_daily_stats
               WHERE stat_date >= CURRENT_DATE - ($1::int * INTERVAL '1 day')`;
    if (customerId != null) {
      sql += ' AND customer_id = $2';
      params.push(customerId);
    }
    sql += ' GROUP BY stat_date ORDER BY stat_date ASC';
    const result = await this.db.query<{ date: string; clicks: string; impressions: string }>(sql, params);
    return result.rows.map((row) => ({
      date: row.date,
      clicks: Number(row.clicks ?? 0),
      impressions: Number(row.impressions ?? 0),
    }));
  }

  async listOpenCriticalIssues(
    customerId: number | undefined,
    limit: number,
  ): Promise<SeoCriticalIssueRow[]> {
    const params: unknown[] = [];
    let sql = `SELECT i.id, i.customer_id, i.url, i.issue_type, i.severity, i.status,
                      c.name AS customer_name
               FROM ${SCHEMA}.seo_technical_issues i
               LEFT JOIN crm_customers c ON c.id = i.customer_id
               WHERE i.severity = 'critical' AND i.status NOT IN ('closed', 'verified')`;
    if (customerId != null) {
      sql += ' AND i.customer_id = $1';
      params.push(customerId);
    }
    sql += ` ORDER BY i.id DESC LIMIT $${params.length + 1}`;
    params.push(limit);
    const result = await this.db.query<{
      id: number;
      customer_id: number;
      url: string;
      issue_type: string;
      severity: string;
      status: string;
      customer_name: string | null;
    }>(sql, params);
    return result.rows.map((row) => ({
      id: row.id,
      customer_id: row.customer_id,
      url: row.url ?? '',
      issue_type: row.issue_type ?? '',
      severity: row.severity ?? '',
      status: row.status ?? '',
      customer_name: row.customer_name ?? '',
    }));
  }

  async patchIntegrations(
    customerId: number,
    patch: Record<string, Record<string, unknown>>,
  ): Promise<SeoClientSettings> {
    const existing = await this.getStoredSettings(customerId);
    const integrations = { ...existing.integrations };
    for (const [key, value] of Object.entries(patch)) {
      integrations[key] = { ...(parseJsonObject(integrations[key]) as object), ...value };
    }
    return this.upsertSettings(customerId, { integrations });
  }

  async saveOAuthIntegration(
    customerId: number,
    provider: 'gsc' | 'ga4',
    tokens: { refresh_token_encrypted: string; site_url?: string; property_id?: string },
  ): Promise<SeoClientSettings> {
    const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
    if (provider === 'gsc') {
      return this.patchIntegrations(customerId, {
        gsc: {
          status: 'connected',
          site_url: tokens.site_url ?? '',
          refresh_token_encrypted: tokens.refresh_token_encrypted,
          connected_at: ts,
          token_type: 'Bearer',
        },
      });
    }
    return this.patchIntegrations(customerId, {
      ga4: {
        status: 'connected',
        property_id: tokens.property_id ?? '',
        refresh_token_encrypted: tokens.refresh_token_encrypted,
        connected_at: ts,
        token_type: 'Bearer',
      },
    });
  }

  async getClientWorkspace(customerId: number): Promise<SeoClientWorkspaceResponse> {
    const hub = await this.hubSummary({ customerId, days: 28 });
    const client = hub.clients.find((c) => c.customer_id === customerId);
    if (!client) {
      throw new NotFoundException({ error: 'seo_client_not_found', customer_id: customerId });
    }
    const [settings, syncRuns, delivery, gscTotals, sources] = await Promise.all([
      this.getSettings(customerId),
      this.listSyncRuns(customerId, 8),
      this.contentDelivery(customerId),
      this.gscTotals(customerId, 28),
      this.loadSeoIdentitySources(),
    ]);
    const integrations = settings.integrations;
    const gsc = parseJsonObject(integrations.gsc);
    const ga4 = parseJsonObject(integrations.ga4);
    return {
      ok: true,
      client,
      settings,
      sites: this.sitesForWorkspace(sources.sites, customerId),
      integrations: {
        gsc: integrationPublic(gsc),
        ga4: integrationPublic(ga4),
      },
      sync_runs: syncRuns,
      gsc_totals: gscTotals,
      content_delivery: delivery,
    };
  }

  async getSettings(customerId: number): Promise<SeoClientSettings> {
    return this.withAgentIdentity(await this.getStoredSettings(customerId));
  }

  private async getStoredSettings(customerId: number): Promise<SeoClientSettings> {
    const result = await this.db.query<{
      customer_id: number;
      domains_json: unknown;
      markets_json: unknown;
      languages_json: unknown;
      industry: string;
      brand_guidelines_json: unknown;
      seo_guidelines_json: unknown;
      aeo_guidelines_json: unknown;
      contract_tier: string;
      notes: string;
      integrations_json: unknown;
      updated_at: Date | null;
    }>(
      `SELECT customer_id, domains_json, markets_json, languages_json, industry,
              brand_guidelines_json, seo_guidelines_json, aeo_guidelines_json,
              contract_tier, notes, integrations_json, updated_at
       FROM ${SCHEMA}.seo_client_settings WHERE customer_id = $1`,
      [customerId],
    );
    const row = result.rows[0];
    if (!row) {
      return {
        customer_id: customerId,
        domains: [],
        markets: [],
        languages: ['vi'],
        industry: '',
        brand_guidelines: {},
        seo_guidelines: {},
        aeo_guidelines: {},
        contract_tier: 'standard',
        notes: '',
        integrations: {},
        updated_at: null,
      };
    }
    const updatedAt = row.updated_at;
    return {
      customer_id: row.customer_id,
      domains: parseJsonArray(row.domains_json),
      markets: parseJsonArray(row.markets_json),
      languages: parseJsonArray(row.languages_json).length
        ? parseJsonArray(row.languages_json)
        : ['vi'],
      industry: row.industry ?? '',
      brand_guidelines: parseJsonObject(row.brand_guidelines_json),
      seo_guidelines: parseJsonObject(row.seo_guidelines_json),
      aeo_guidelines: parseJsonObject(row.aeo_guidelines_json),
      contract_tier: row.contract_tier ?? 'standard',
      notes: row.notes ?? '',
      integrations: parseJsonObject(row.integrations_json),
      updated_at: updatedAt
        ? updatedAt instanceof Date
          ? updatedAt.toISOString()
          : String(updatedAt)
        : null,
    };
  }

  private async loadSeoIdentitySources(): Promise<{
    settings: SeoSettingsIdentity[];
    sites: SeoAgentSiteIdentity[];
    projects: SeoProjectIdentity[];
    crmNames: Map<number, string>;
  }> {
    const [settingsRows, siteRows, projectRows, crmRows] = await Promise.all([
      this.db.query<{
        customer_id: number;
        domains_json: unknown;
        markets_json: unknown;
        industry: string;
        contract_tier: string;
      }>(
        `SELECT customer_id, domains_json, markets_json, industry, contract_tier
         FROM ${SCHEMA}.seo_client_settings
         ORDER BY customer_id ASC`,
      ),
      this.db.query<{
        id: string;
        customer_id: number;
        project_id: string | null;
        seo_project_id: number | null;
        project_name: string;
        domain: string;
        industry: string | null;
        market_code: string | null;
        active: boolean;
      }>(
        `SELECT id::text AS id, customer_id, project_id::text AS project_id, seo_project_id, project_name,
                domain, industry, market_code, active
         FROM seo_agent_sites
         ORDER BY customer_id ASC, domain ASC`,
      ),
      this.db.query<{ id: number; customer_id: number; name: string }>(
        `SELECT id, customer_id, name FROM ${SCHEMA}.seo_projects ORDER BY customer_id ASC, id ASC`,
      ),
      this.db.query<{ id: number; name: string }>(`SELECT id, name FROM crm_customers`),
    ]);
    return {
      settings: settingsRows.rows.map((row) => ({
        customer_id: Number(row.customer_id),
        domains: parseJsonArray(row.domains_json),
        markets: parseJsonArray(row.markets_json),
        industry: row.industry ?? '',
        contract_tier: row.contract_tier ?? 'standard',
      })),
      sites: siteRows.rows.map((row) => ({
        id: row.id,
        customer_id: Number(row.customer_id),
        project_id: row.project_id,
        seo_project_id: row.seo_project_id == null ? null : Number(row.seo_project_id),
        project_name: row.project_name ?? '',
        domain: row.domain ?? '',
        industry: row.industry ?? '',
        market_code: row.market_code ?? '',
        active: row.active !== false,
      })),
      projects: projectRows.rows.map((row) => ({
        id: Number(row.id),
        customer_id: Number(row.customer_id),
        name: row.name ?? '',
      })),
      crmNames: new Map(crmRows.rows.map((row) => [Number(row.id), String(row.name ?? '')])),
    };
  }

  private async withAgentIdentity(settings: SeoClientSettings): Promise<SeoClientSettings> {
    const sources = await this.loadSeoIdentitySources();
    const identity = resolveSeoClientIdentity({
      customerId: settings.customer_id,
      settings: {
        customer_id: settings.customer_id,
        domains: settings.domains,
        markets: settings.markets,
        industry: settings.industry,
        contract_tier: settings.contract_tier,
      },
      sites: sources.sites,
      projects: sources.projects,
      crmName: sources.crmNames.get(settings.customer_id) ?? '',
    });
    const ownSites = sources.sites.filter(
      (site) => Number(site.customer_id) === settings.customer_id && String(site.domain ?? '').trim(),
    );
    return {
      ...settings,
      domains: ownSites.length > 0 ? identity.domains : settings.domains.length > 0 ? settings.domains : identity.domains,
      markets: settings.markets.length > 0 ? settings.markets : identity.markets,
      industry: ownSites.length > 0 ? identity.industry : settings.industry.trim() ? settings.industry : identity.industry,
    };
  }

  private sitesForWorkspace(sites: SeoAgentSiteIdentity[], customerId: number): SeoClientSiteIdentity[] {
    return sites
      .filter((site) => Number(site.customer_id) === customerId && String(site.id ?? '').trim())
      .map((site) => ({
        id: String(site.id),
        project_name: site.project_name ?? '',
        domain: site.domain ?? '',
        industry: site.industry ?? '',
      }));
  }

  private connectionNeedsDomainWarning(integrations: Record<string, unknown>, gscProperty: string): boolean {
    const gsc = parseJsonObject(integrations.gsc);
    const ga4 = parseJsonObject(integrations.ga4);
    const gscConnected = Boolean(gsc.refresh_token_encrypted || gsc.site_url || gscProperty.trim());
    const ga4Connected = Boolean(ga4.refresh_token_encrypted || ga4.property_id);
    return gscConnected || ga4Connected;
  }

  private async withTransaction<T>(fn: (db: SeoAdminQuery) => Promise<T>): Promise<T> {
    if (this.executor) {
      await this.executor.query('BEGIN');
      try {
        const result = await fn(this.executor);
        await this.executor.query('COMMIT');
        return result;
      } catch (err) {
        await this.executor.query('ROLLBACK');
        throw err;
      }
    }
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client as unknown as SeoAdminQuery);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateClientSiteIdentity(
    customerId: number,
    siteId: string,
    body: SeoClientSiteUpdateBody,
  ): Promise<SeoClientSiteIdentity> {
    return this.withTransaction(async (db) => {
      const current = await db.query<{
        id: string;
        project_name: string;
        domain: string;
        base_url: string | null;
        industry: string | null;
        gsc_property: string | null;
      }>(
        `SELECT id::text AS id, project_name, domain, base_url, industry, gsc_property
         FROM seo_agent_sites
         WHERE id = $1::uuid AND customer_id = $2
         FOR UPDATE`,
        [siteId, customerId],
      );
      const site = current.rows[0];
      if (!site) {
        throw new NotFoundException({ error: 'seo_site_not_found', customer_id: customerId, site_id: siteId });
      }
      const storedDomain = String(site.domain ?? '');
      const domainUnchanged =
        body.domain == null ||
        String(body.domain).trim() === storedDomain.trim() ||
        normalizeSiteDomain(body.domain) === normalizeSiteDomain(storedDomain);
      const nextDomain = domainUnchanged ? storedDomain : normalizeSiteDomain(body.domain as string);
      const nextName = body.project_name == null ? site.project_name : String(body.project_name).trim();
      const nextIndustry = body.industry == null ? site.industry ?? '' : String(body.industry).trim();
      if (!nextName) {
        throw new BadRequestException({ error: 'project_name_required', message: 'Tên dự án không được để trống.' });
      }
      if (!domainUnchanged) {
        const settings = await db.query<{ integrations_json: unknown }>(
          `SELECT integrations_json FROM ${SCHEMA}.seo_client_settings WHERE customer_id = $1`,
          [customerId],
        );
        const integrations = parseJsonObject(settings.rows[0]?.integrations_json);
        if (
          this.connectionNeedsDomainWarning(integrations, String(site.gsc_property ?? '')) &&
          body.confirm_domain_change !== true
        ) {
          throw new ConflictException({
            error: 'domain_change_affects_connection',
            message: 'Đổi domain có thể ảnh hưởng kết nối GSC/GA4. Xác nhận trước khi lưu.',
          });
        }
      }
      try {
        if (domainUnchanged) {
          await db.query(
            `UPDATE seo_agent_sites
             SET project_name = $3, industry = $4
             WHERE id = $1::uuid AND customer_id = $2`,
            [siteId, customerId, nextName, nextIndustry],
          );
        } else {
          await db.query(
            `UPDATE seo_agent_sites
             SET project_name = $3, domain = $4, industry = $5, base_url = $6
             WHERE id = $1::uuid AND customer_id = $2`,
            [siteId, customerId, nextName, nextDomain, nextIndustry, `https://${nextDomain}`],
          );
        }
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === '23505') {
          throw new ConflictException({ error: 'site_domain_taken', message: 'Domain này đã gắn với website khác.' });
        }
        throw err;
      }
      const domains = await db.query<{ domain: string }>(
        `SELECT domain FROM seo_agent_sites
         WHERE customer_id = $1 AND COALESCE(domain, '') <> ''
         ORDER BY domain ASC`,
        [customerId],
      );
      await db.query(
        `INSERT INTO ${SCHEMA}.seo_client_settings (customer_id, domains_json, industry, updated_at)
         VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (customer_id) DO UPDATE SET
           domains_json = EXCLUDED.domains_json,
           industry = CASE WHEN EXCLUDED.industry <> '' THEN EXCLUDED.industry ELSE ${SCHEMA}.seo_client_settings.industry END,
           updated_at = NOW()`,
        [customerId, JSON.stringify(domains.rows.map((row) => row.domain)), nextIndustry],
      );
      return { id: site.id, project_name: nextName, domain: nextDomain, industry: nextIndustry };
    });
  }

  async upsertSettings(customerId: number, body: SeoSettingsUpdateBody): Promise<SeoClientSettings> {
    const existing = await this.getStoredSettings(customerId);
    const merged: SeoClientSettings = {
      ...existing,
      domains: body.domains ?? existing.domains,
      markets: body.markets ?? existing.markets,
      languages: body.languages ?? existing.languages,
      industry: body.industry ?? existing.industry,
      brand_guidelines: body.brand_guidelines ?? existing.brand_guidelines,
      seo_guidelines: body.seo_guidelines ?? existing.seo_guidelines,
      aeo_guidelines: body.aeo_guidelines ?? existing.aeo_guidelines,
      contract_tier: body.contract_tier ?? existing.contract_tier,
      notes: body.notes ?? existing.notes,
      integrations: body.integrations
        ? { ...existing.integrations, ...body.integrations }
        : existing.integrations,
      updated_at: new Date().toISOString(),
    };
    await this.db.query(
      `INSERT INTO ${SCHEMA}.seo_client_settings (
         customer_id, domains_json, markets_json, languages_json, industry,
         brand_guidelines_json, seo_guidelines_json, aeo_guidelines_json,
         contract_tier, notes, integrations_json, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
       ON CONFLICT (customer_id) DO UPDATE SET
         domains_json = EXCLUDED.domains_json,
         markets_json = EXCLUDED.markets_json,
         languages_json = EXCLUDED.languages_json,
         industry = EXCLUDED.industry,
         brand_guidelines_json = EXCLUDED.brand_guidelines_json,
         seo_guidelines_json = EXCLUDED.seo_guidelines_json,
         aeo_guidelines_json = EXCLUDED.aeo_guidelines_json,
         contract_tier = EXCLUDED.contract_tier,
         notes = EXCLUDED.notes,
         integrations_json = EXCLUDED.integrations_json,
         updated_at = NOW()`,
      [
        customerId,
        JSON.stringify(merged.domains),
        JSON.stringify(merged.markets),
        JSON.stringify(merged.languages),
        merged.industry,
        JSON.stringify(merged.brand_guidelines),
        JSON.stringify(merged.seo_guidelines),
        JSON.stringify(merged.aeo_guidelines),
        merged.contract_tier,
        merged.notes,
        JSON.stringify(merged.integrations),
      ],
    );
    return this.getSettings(customerId);
  }

  async listSyncRuns(customerId: number, limit = 10): Promise<SeoSyncRunRow[]> {
    const result = await this.db.query<{
      id: number;
      customer_id: number;
      source: string;
      status: string;
      started_at: Date | null;
      finished_at: Date | null;
      rows_imported: number;
      error_message: string;
    }>(
      `SELECT id, customer_id, source, status, started_at, finished_at, rows_imported, error_message
       FROM ${SCHEMA}.seo_sync_runs
       WHERE customer_id = $1
       ORDER BY COALESCE(started_at, finished_at) DESC NULLS LAST, id DESC
       LIMIT $2`,
      [customerId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      customer_id: row.customer_id,
      source: row.source,
      status: row.status,
      started_at: row.started_at ? row.started_at.toISOString() : null,
      finished_at: row.finished_at ? row.finished_at.toISOString() : null,
      rows_imported: row.rows_imported,
      error_message: row.error_message ?? '',
    }));
  }

  async createSyncRun(customerId: number, source: string): Promise<number> {
    const result = await this.db.query<{ id: string }>(
      `INSERT INTO ${SCHEMA}.seo_sync_runs (customer_id, source, status, started_at)
       VALUES ($1, $2, 'pending', NOW())
       RETURNING id`,
      [customerId, source],
    );
    return Number(result.rows[0]?.id ?? 0);
  }

  async listClientTasks(customerId: number): Promise<SeoClientTasksResponse> {
    const serviceTasks = await this.listServiceTasks(customerId);
    const technicalIssues = await this.listTechnicalIssues(customerId);
    return {
      ok: true,
      customer_id: customerId,
      service_tasks: serviceTasks,
      technical_issues: technicalIssues,
      open_count: serviceTasks.length + technicalIssues.length,
    };
  }

  private async listServiceTasks(customerId: number): Promise<SeoClientTaskServiceRow[]> {
    const result = await this.db.query<{
      id: number;
      lifecycle_id: number;
      service_slug: string;
      stage: string;
      title: string;
      due_on: string | null;
    }>(
      `SELECT t.id, t.lifecycle_id, lc.service_slug, t.stage, t.title, COALESCE(NULLIF(t.form_data->>'due_date', ''), NULLIF(t.form_data->>'due_at', ''), NULLIF(t.form_data->>'due', '')) AS due_on
       FROM crm_svc_tasks t
       INNER JOIN crm_service_lifecycle lc ON lc.id = t.lifecycle_id
       WHERE lc.customer_id = $1
         AND lc.service_slug = ANY($2::text[])
         AND t.is_done = FALSE
       ORDER BY lc.id DESC, t.stage, t.step_index ASC, t.id ASC`,
      [customerId, SEO_AEO_SERVICE_SLUGS],
    );
    return result.rows.map((row) => ({
      kind: 'service',
      task_id: row.id,
      lifecycle_id: row.lifecycle_id,
      service_slug: row.service_slug,
      stage: row.stage,
      title: row.title || `Task #${row.id}`,
      due_on: row.due_on ?? '',
      url: `/crm/service-delivery/${row.lifecycle_id}#task-card-${row.id}`,
    }));
  }

  private async listTechnicalIssues(customerId: number): Promise<SeoClientTaskTechnicalRow[]> {
    const result = await this.db.query<{
      id: number;
      issue_type: string;
      url: string;
      severity: string;
      status: string;
      crm_task_id: number | null;
      lifecycle_id: number | null;
    }>(
      `SELECT id, issue_type, url, severity, status, crm_task_id, lifecycle_id
       FROM ${SCHEMA}.seo_technical_issues
       WHERE customer_id = $1 AND status NOT IN ('closed', 'verified')
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, id DESC`,
      [customerId],
    );
    return result.rows.map((issue) => {
      const taskId = issue.crm_task_id;
      const lifecycleId = issue.lifecycle_id;
      let url = `/seo/technical?customer_id=${customerId}`;
      if (taskId && lifecycleId) {
        url = `/crm/service-delivery/${lifecycleId}#task-card-${taskId}`;
      }
      return {
        kind: 'technical',
        issue_id: issue.id,
        crm_task_id: taskId,
        lifecycle_id: lifecycleId,
        title: `${issue.issue_type || 'issue'} — ${issue.url || ''}`.slice(0, 120),
        severity: issue.severity ?? '',
        status: issue.status ?? '',
        url,
      };
    });
  }
}
