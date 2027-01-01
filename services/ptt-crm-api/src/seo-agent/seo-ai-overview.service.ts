import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';
import { seoAiOverviewEnabled } from './seo-report-flags';
import { previousSeoReportPeriod } from './seo-report-period';
import { parseMonth } from './seo-monthly-report.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { competitorEntries, normalizeDomain } from './seo-competitor-profiles.service';
import {
  AI_OVERVIEW_DEVICE,
  AI_OVERVIEW_LANGUAGE,
  AI_OVERVIEW_LOCATION,
  AI_OVERVIEW_QUERY_CAP,
  aiOverviewReserveUsd,
  fetchAiOverviewSerp,
  matchAiOverviewBrands,
  parseAiOverviewSerp,
} from './seo-ai-overview';

const SOURCE = 'ai_overview';

export interface BudgetHold {
  allow: boolean;
  reason?: string;
  settle?: (costUsd: number) => Promise<void>;
  release?: () => Promise<void>;
}

export interface BudgetGate {
  (costUsd: number): Promise<BudgetHold>;
}

@Injectable()
export class SeoAiOverviewService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly inputs: SeoReportInputsRepository,
    private readonly monthly: SeoMonthlyReportRepository,
  ) {}

  private db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  private async tableReady(name: string): Promise<boolean> {
    const ready = await this.db().query(`SELECT to_regclass($1) AS name`, [`public.${name}`]);
    return Boolean(ready.rows[0]?.name);
  }

  private async assertCustomer(customerId: string, scope: ClientScope): Promise<void> {
    if (!/^[1-9]\d*$/.test(customerId)) throw new BadRequestException({ error: 'invalid_customer_id' });
    const customer = await this.monthly.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: customerId });
    if (!scope.restricted) return;
    if (!customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
  }

  async readForCustomer(customerId: string, period: string, scope: ClientScope) {
    await this.assertCustomer(customerId, scope);
    return this.readAiOverviewForReport(customerId, period);
  }

  async readAiOverviewForReport(customerId: string, periodRaw: string) {
    const period = periodRaw.trim() || previousSeoReportPeriod();
    if (!seoAiOverviewEnabled()) {
      return empty(customerId, period, 'tắt cờ');
    }
    if (!parseMonth(period)) return empty(customerId, period, 'kỳ không hợp lệ');
    if (!(await this.tableReady('seo_ai_overview_checks'))) return empty(customerId, period, 'bảng AI Overview chưa có');
    const rows = await this.db().query(
      `SELECT query, checked_at::text, has_ai_overview, brand_mentioned, brand_cited,
              competitors_mentioned, cited_urls, cited_domains, location_code, language_code, device,
              source, manual_input_id::text, entered_by, entered_at::text, cost_usd
         FROM seo_ai_overview_checks
        WHERE customer_id = $1::bigint AND period = $2
        ORDER BY query, source`,
      [customerId, period],
    );
    const approved = await this.approvedScreenshotIds(customerId, period);
    const chosen = pickRows(rows.rows, approved);
    if (!chosen.length) {
      const reason = await this.sourceReason(customerId, period);
      return empty(customerId, period, reason || 'chưa kiểm');
    }
    const checked = chosen.length;
    return {
      customerId,
      period,
      source: SOURCE,
      missingLabel: 'Chưa có dữ liệu',
      reason: null,
      smallSample: checked > 0 && checked < 5,
      smallSampleNote: checked > 0 && checked < 5 ? `mẫu nhỏ: ${checked} truy vấn` : null,
      checkedQueries: checked,
      rows: chosen.map(mapRow),
    };
  }

  async runJob(input: {
    customerId: string;
    period?: string;
    env: SeoEnv;
    http: SeoHttp;
    budget?: BudgetGate;
    now?: Date;
  }): Promise<{ status: string; reason: string; checked: number; costUsd: number }> {
    if (!seoAiOverviewEnabled()) return { status: 'tắt cờ', reason: 'SEO_AI_OVERVIEW_ENABLED', checked: 0, costUsd: 0 };
    const period = (input.period ?? '').trim() || previousSeoReportPeriod(input.now);
    if (!parseMonth(period)) return { status: 'lỗi nguồn', reason: 'kỳ không hợp lệ', checked: 0, costUsd: 0 };
    if (!(await this.tableReady('seo_ai_overview_checks'))) {
      return { status: 'lỗi nguồn', reason: 'bảng AI Overview chưa có', checked: 0, costUsd: 0 };
    }
    const site = await this.loadSite(input.customerId);
    if (!site) {
      await this.writeSource(input.customerId, period, 'chưa đồng bộ', 'chưa cấu hình truy vấn');
      return { status: 'chưa đồng bộ', reason: 'chưa cấu hình truy vấn', checked: 0, costUsd: 0 };
    }
    const queries = await this.loadQueries(site.id);
    if (!queries.length) {
      await this.writeSource(input.customerId, period, 'chưa đồng bộ', 'chưa cấu hình truy vấn');
      return { status: 'chưa đồng bộ', reason: 'chưa cấu hình truy vấn', checked: 0, costUsd: 0 };
    }
    const competitors = await this.loadCompetitors(input.customerId, site.competitors);
    let costUsd = 0;
    let checked = 0;
    const checkedAt = (input.now ?? new Date()).toISOString();
    for (const query of queries) {
      const gate = input.budget ? await input.budget(aiOverviewReserveUsd()) : { allow: true };
      if (!gate.allow) {
        await this.writeSource(input.customerId, period, 'vượt ngân sách', gate.reason || 'vượt ngân sách');
        return { status: 'vượt ngân sách', reason: 'vượt ngân sách', checked, costUsd };
      }
      let response;
      try {
        response = await fetchAiOverviewSerp(input.env, input.http, query);
      } catch (err) {
        if (gate.release) await gate.release();
        const reason = err instanceof Error ? err.message : 'ai_overview_failed';
        await this.writeSource(input.customerId, period, 'lỗi nguồn', reason);
        return { status: 'lỗi nguồn', reason, checked, costUsd };
      }
      const parsed = parseAiOverviewSerp(response.body);
      const rowCost = parsed?.costUsd ?? aiOverviewReserveUsd();
      if (gate.settle) await gate.settle(rowCost);
      if (response.status >= 400) {
        await this.writeSource(input.customerId, period, 'lỗi nguồn', `http_${response.status}`);
        return { status: 'lỗi nguồn', reason: `http_${response.status}`, checked, costUsd };
      }
      if (!parsed) {
        await this.writeSource(input.customerId, period, 'lỗi nguồn', 'ai_overview_task_failed');
        return { status: 'lỗi nguồn', reason: 'ai_overview_task_failed', checked, costUsd };
      }
      const match = parsed.hasAiOverview
        ? matchAiOverviewBrands({
          text: parsed.text,
          citedUrls: parsed.citedUrls,
          brandNames: site.brandNames,
          brandDomains: site.brandDomains.length ? site.brandDomains : [site.domain],
          competitors,
        })
        : { brandMentioned: false, brandCited: false, competitorsMentioned: [] as string[] };
      costUsd += rowCost;
      await this.upsertSerp({
        customerId: input.customerId,
        siteId: site.id,
        period,
        query,
        checkedAt,
        hasAiOverview: parsed.hasAiOverview,
        brandMentioned: parsed.hasAiOverview ? match.brandMentioned : null,
        brandCited: parsed.hasAiOverview ? match.brandCited : null,
        competitorsMentioned: match.competitorsMentioned,
        citedUrls: parsed.citedUrls,
        citedDomains: parsed.citedDomains,
        costUsd: rowCost,
      });
      checked += 1;
    }
    await this.writeSource(input.customerId, period, 'ok', '');
    return { status: 'ok', reason: '', checked, costUsd };
  }

  private async loadSite(customerId: string): Promise<{
    id: string;
    domain: string;
    brandNames: string[];
    brandDomains: string[];
    competitors: unknown;
  } | null> {
    const site = await this.db().query(
      `SELECT id::text, domain, brand_names, brand_domains, competitors
         FROM seo_agent_sites
        WHERE customer_id = $1::bigint AND active IS TRUE
        ORDER BY created_at LIMIT 1`,
      [customerId],
    );
    const row = site.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      domain: String(row.domain ?? ''),
      brandNames: Array.isArray(row.brand_names) ? row.brand_names.map((item: unknown) => String(item)) : [],
      brandDomains: Array.isArray(row.brand_domains) ? row.brand_domains.map((item: unknown) => String(item)) : [],
      competitors: row.competitors,
    };
  }

  private async loadQueries(siteId: string): Promise<string[]> {
    if (!(await this.tableReady('seo_agent_geo_prompts'))) return [];
    const prompts = await this.db().query(
      `SELECT prompt_text FROM seo_agent_geo_prompts
        WHERE site_id = $1::uuid AND active IS TRUE
        ORDER BY priority, prompt_text
        LIMIT $2`,
      [siteId, AI_OVERVIEW_QUERY_CAP],
    );
    return prompts.rows.map((row) => String(row.prompt_text ?? '').trim()).filter(Boolean);
  }

  private async loadCompetitors(customerId: string, fallback: unknown): Promise<Array<{ name: string; domain: string }>> {
    if (await this.tableReady('seo_competitor_profiles')) {
      const rows = await this.db().query(
        `SELECT name, domain FROM seo_competitor_profiles
          WHERE customer_id = $1::bigint AND approval_status = 'approved' AND active IS TRUE`,
        [customerId],
      );
      return rows.rows
        .map((row) => ({ name: String(row.name || row.domain), domain: normalizeDomain(String(row.domain ?? '')) }))
        .filter((row) => row.domain);
    }
    return competitorEntries(fallback);
  }

  private async upsertSerp(row: {
    customerId: string;
    siteId: string;
    period: string;
    query: string;
    checkedAt: string;
    hasAiOverview: boolean;
    brandMentioned: boolean | null;
    brandCited: boolean | null;
    competitorsMentioned: string[];
    citedUrls: string[];
    citedDomains: string[];
    costUsd: number;
  }): Promise<void> {
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM seo_ai_overview_checks
          WHERE site_id = $1::uuid AND period = $2 AND query = $3 AND source = 'serp'`,
        [row.siteId, row.period, row.query],
      );
      await client.query(
        `INSERT INTO seo_ai_overview_checks
           (customer_id, site_id, period, query, checked_at, has_ai_overview, brand_mentioned, brand_cited,
            competitors_mentioned, cited_urls, cited_domains, location_code, language_code, device, source, cost_usd)
         VALUES ($1::bigint, $2::uuid, $3, $4, $5::timestamptz, $6, $7, $8, $9::jsonb, $10::text[], $11::text[], $12, $13, $14, 'serp', $15)`,
        [
          row.customerId, row.siteId, row.period, row.query, row.checkedAt, row.hasAiOverview,
          row.brandMentioned, row.brandCited, JSON.stringify(row.competitorsMentioned),
          row.citedUrls, row.citedDomains, AI_OVERVIEW_LOCATION, AI_OVERVIEW_LANGUAGE, AI_OVERVIEW_DEVICE, row.costUsd,
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async approvedScreenshotIds(customerId: string, period: string): Promise<Set<string>> {
    try {
      const rows = await this.inputs.listManualInputs({ customerId, period, inputType: 'ai_overview_screenshot' });
      return new Set(rows.filter((row) => row.approval_status === 'approved').map((row) => row.id));
    } catch {
      return new Set();
    }
  }

  private async writeSource(customerId: string, period: string, status: string, reason: string): Promise<void> {
    try {
      await this.inputs.upsertSourceStatus({ customerId, period, source: SOURCE, status, reason });
    } catch {
      // GĐ1 source-status table may be absent. The job already checked the GĐ3 table.
    }
  }

  private async sourceReason(customerId: string, period: string): Promise<string | null> {
    try {
      const row = (await this.inputs.listSourceStatus(customerId, period)).find((item) => item.source === SOURCE);
      if (!row || row.status === 'ok') return null;
      return row.reason || row.status;
    } catch {
      return null;
    }
  }
}

function empty(customerId: string, period: string, reason: string) {
  return {
    customerId,
    period,
    source: SOURCE,
    missingLabel: 'Chưa có dữ liệu',
    reason,
    smallSample: false,
    smallSampleNote: null,
    checkedQueries: 0,
    rows: [],
  };
}

function pickRows(rows: Array<Record<string, unknown>>, approved: Set<string>): Array<Record<string, unknown>> {
  const byQuery = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const query = String(row.query ?? '');
    if (!query) continue;
    if (row.source === 'serp') {
      byQuery.set(query, row);
      continue;
    }
    const current = byQuery.get(query);
    if (
      row.source === 'screenshot'
      && row.manual_input_id
      && approved.has(String(row.manual_input_id))
      && (!current || current.source !== 'serp')
    ) {
      byQuery.set(query, row);
    }
  }
  return [...byQuery.values()];
}

function mapRow(row: Record<string, unknown>) {
  return {
    query: String(row.query),
    checkedAt: row.checked_at == null ? null : String(row.checked_at),
    hasAiOverview: row.has_ai_overview === true,
    brandMentioned: row.brand_mentioned == null ? null : row.brand_mentioned === true,
    brandCited: row.brand_cited == null ? null : row.brand_cited === true,
    competitorsMentioned: Array.isArray(row.competitors_mentioned) ? row.competitors_mentioned : [],
    citedUrls: Array.isArray(row.cited_urls) ? row.cited_urls : [],
    citedDomains: Array.isArray(row.cited_domains) ? row.cited_domains : [],
    locationCode: row.location_code == null ? null : Number(row.location_code),
    languageCode: row.language_code == null ? null : String(row.language_code),
    device: row.device == null ? null : String(row.device),
    source: String(row.source),
    manualLabel: row.source === 'screenshot' ? 'nhập tay' : null,
    enteredBy: row.entered_by == null ? null : String(row.entered_by),
    enteredAt: row.entered_at == null ? null : String(row.entered_at),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
  };
}
