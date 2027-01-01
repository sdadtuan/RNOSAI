import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';
import { seoGscAiEnabled } from './seo-report-flags';
import { previousSeoReportPeriod } from './seo-report-period';
import { parseMonth } from './seo-monthly-report.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import {
  GSC_AI_AVAILABLE_FROM,
  gscAiPeriodBeforeAvailability,
  gscAiQueryStart,
  queryGscAi,
} from './seo-gsc-ai';

const MISSING = 'Chưa có dữ liệu';
const SOURCE = 'gsc_ai';

export interface GscAiDay {
  day: string;
  clicks: number | null;
  impressions: number | null;
  ctr: number | null;
}

export interface GscAiPage {
  page: string;
  clicks: number | null;
  impressions: number | null;
  ctr: number | null;
}

export interface GscAiScreen {
  customerId: string;
  period: string;
  source: 'gsc_ai';
  missingLabel: string;
  reason: string | null;
  siteClicks: number | null;
  siteImpressions: number | null;
  siteCtr: number | null;
  days: GscAiDay[];
  pages: GscAiPage[];
}

@Injectable()
export class SeoGscAiService implements OnModuleDestroy {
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

  private async tableReady(): Promise<boolean> {
    const ready = await this.db().query(`SELECT to_regclass('public.seo_gsc_ai_daily') AS name`);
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

  async readForCustomer(customerId: string, period: string, scope: ClientScope): Promise<GscAiScreen> {
    await this.assertCustomer(customerId, scope);
    return this.readGscAiForReport(customerId, period);
  }

  /** Shared by MH14 and the monthly-report reader. Does not call GSC. */
  async readGscAiForReport(customerId: string, periodRaw: string): Promise<GscAiScreen> {
    const period = periodRaw.trim() || previousSeoReportPeriod();
    if (!seoGscAiEnabled()) return empty(customerId, period, 'tắt cờ');
    const month = parseMonth(period);
    if (!month) return empty(customerId, period, 'kỳ không hợp lệ');
    if (gscAiPeriodBeforeAvailability(month.toDate)) {
      return empty(customerId, period, 'GSC AI chỉ có dữ liệu từ 18/05/2026');
    }
    if (!(await this.tableReady())) return empty(customerId, period, 'bảng GSC AI chưa có');
    const rows = await this.db().query(
      `SELECT stat_date::text AS day, scope_level, page, clicks, impressions, ctr
         FROM seo_gsc_ai_daily
        WHERE customer_id = $1::bigint
          AND stat_date >= $2::date
          AND stat_date <= $3::date
        ORDER BY stat_date, scope_level, page`,
      [customerId, month.fromDate, month.toDate],
    );
    if (!rows.rows.length) {
      const status = await this.sourceReason(customerId, period);
      return empty(customerId, period, status || 'chưa đồng bộ');
    }
    const siteRows = rows.rows.filter((row) => row.scope_level === 'site');
    const pageRows = rows.rows.filter((row) => row.scope_level === 'page');
    const days: GscAiDay[] = siteRows.map((row) => ({
      day: String(row.day).slice(0, 10),
      clicks: intOrNull(row.clicks),
      impressions: intOrNull(row.impressions),
      ctr: numOrNull(row.ctr),
    }));
    const pages = rollupPages(pageRows);
    return {
      customerId,
      period,
      source: SOURCE,
      missingLabel: MISSING,
      reason: null,
      siteClicks: sumKnown(days.map((row) => row.clicks)),
      siteImpressions: sumKnown(days.map((row) => row.impressions)),
      siteCtr: ratio(sumKnown(days.map((row) => row.clicks)), sumKnown(days.map((row) => row.impressions))),
      days,
      pages,
    };
  }

  async runJob(input: {
    customerId: string;
    period?: string;
    env: SeoEnv;
    http: SeoHttp;
    now?: Date;
  }): Promise<{ status: string; reason: string; siteRows: number; pageRows: number }> {
    if (!seoGscAiEnabled()) return { status: 'tắt cờ', reason: 'SEO_GSC_AI_ENABLED', siteRows: 0, pageRows: 0 };
    const period = (input.period ?? '').trim() || previousSeoReportPeriod(input.now);
    const month = parseMonth(period);
    if (!month) return { status: 'lỗi nguồn', reason: 'kỳ không hợp lệ', siteRows: 0, pageRows: 0 };
    if (!(await this.tableReady())) {
      return { status: 'lỗi nguồn', reason: 'bảng GSC AI chưa có', siteRows: 0, pageRows: 0 };
    }
    if (gscAiPeriodBeforeAvailability(month.toDate)) {
      await this.writeSource(input.customerId, period, 'chưa đồng bộ', 'GSC AI chỉ có dữ liệu từ 18/05/2026');
      return { status: 'chưa đồng bộ', reason: 'GSC AI chỉ có dữ liệu từ 18/05/2026', siteRows: 0, pageRows: 0 };
    }
    const site = await this.db().query(
      `SELECT id::text, gsc_property FROM seo_agent_sites
        WHERE customer_id = $1::bigint AND active IS TRUE
        ORDER BY created_at LIMIT 1`,
      [input.customerId],
    );
    const siteId = site.rows[0]?.id ? String(site.rows[0].id) : '';
    const property = site.rows[0]?.gsc_property ? String(site.rows[0].gsc_property) : '';
    if (!siteId || !property) {
      await this.writeSource(input.customerId, period, 'chưa đồng bộ', 'Site chưa có GSC property');
      return { status: 'chưa đồng bộ', reason: 'Site chưa có GSC property', siteRows: 0, pageRows: 0 };
    }
    const start = gscAiQueryStart(month.fromDate);
    const end = month.toDate;
    const nowMs = (input.now ?? new Date()).getTime();
    let siteResult;
    let pageResult;
    try {
      siteResult = await queryGscAi(input.env, input.http, property, start, end, ['date'], nowMs);
      pageResult = await queryGscAi(input.env, input.http, property, start, end, ['date', 'page'], nowMs);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'gsc_ai_failed';
      await this.writeSource(input.customerId, period, 'lỗi nguồn', reason);
      return { status: 'lỗi nguồn', reason, siteRows: 0, pageRows: 0 };
    }
    if (siteResult.error || pageResult.error) {
      const reason = siteResult.error || pageResult.error || 'gsc_ai_failed';
      await this.writeSource(input.customerId, period, 'lỗi nguồn', reason);
      return { status: 'lỗi nguồn', reason, siteRows: 0, pageRows: 0 };
    }
    const siteRows = siteResult.rows ?? [];
    const pageRows = pageResult.rows ?? [];
    if (!siteRows.length && !pageRows.length) {
      await this.writeSource(input.customerId, period, 'chưa đồng bộ', 'GSC AI không trả dòng nào trong kỳ');
      return { status: 'chưa đồng bộ', reason: 'GSC AI không trả dòng nào trong kỳ', siteRows: 0, pageRows: 0 };
    }
    const client = await this.db().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM seo_gsc_ai_daily
          WHERE site_id = $1::uuid AND stat_date >= $2::date AND stat_date <= $3::date`,
        [siteId, month.fromDate, month.toDate],
      );
      for (const row of siteRows) {
        await this.insertRow(client, input.customerId, siteId, row.day, 'site', null, row.clicks, row.impressions, row.ctr);
      }
      for (const row of pageRows) {
        await this.insertRow(client, input.customerId, siteId, row.day, 'page', row.page, row.clicks, row.impressions, row.ctr);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await this.writeSource(input.customerId, period, 'ok', '');
    return { status: 'ok', reason: '', siteRows: siteRows.length, pageRows: pageRows.length };
  }

  private async insertRow(
    client: PoolClient,
    customerId: string,
    siteId: string,
    day: string,
    scope: 'site' | 'page',
    page: string | null,
    clicks: number | null,
    impressions: number | null,
    ctr: number | null,
  ): Promise<void> {
    await client.query(
      `INSERT INTO seo_gsc_ai_daily (customer_id, site_id, stat_date, scope_level, page, clicks, impressions, ctr, fetched_at)
       VALUES ($1::bigint, $2::uuid, $3::date, $4, $5, $6, $7, $8, NOW())`,
      [customerId, siteId, day, scope, page, clicks, impressions, ctr],
    );
  }

  private async writeSource(customerId: string, period: string, status: string, reason: string): Promise<void> {
    try {
      await this.inputs.upsertSourceStatus({ customerId, period, source: SOURCE, status, reason });
    } catch {
      // Source-status table may be absent before GĐ1 SQL. The GĐ3 job already checked its own table.
    }
  }

  private async sourceReason(customerId: string, period: string): Promise<string | null> {
    try {
      const row = (await this.inputs.listSourceStatus(customerId, period)).find((item) => item.source === SOURCE);
      if (!row) return null;
      if (row.status === 'ok') return null;
      return row.reason || row.status;
    } catch {
      return null;
    }
  }
}

function empty(customerId: string, period: string, reason: string): GscAiScreen {
  return {
    customerId,
    period,
    source: SOURCE,
    missingLabel: MISSING,
    reason,
    siteClicks: null,
    siteImpressions: null,
    siteCtr: null,
    days: [],
    pages: [],
  };
}

function rollupPages(rows: Array<Record<string, unknown>>): GscAiPage[] {
  const map = new Map<string, { clicks: number | null; impressions: number | null }>();
  for (const row of rows) {
    const page = String(row.page ?? '');
    if (!page) continue;
    const current = map.get(page) ?? { clicks: null, impressions: null };
    current.clicks = addKnown(current.clicks, intOrNull(row.clicks));
    current.impressions = addKnown(current.impressions, intOrNull(row.impressions));
    map.set(page, current);
  }
  return [...map.entries()]
    .map(([page, value]) => ({
      page,
      clicks: value.clicks,
      impressions: value.impressions,
      ctr: ratio(value.clicks, value.impressions),
    }))
    .sort((a, b) => (b.impressions ?? -1) - (a.impressions ?? -1) || a.page.localeCompare(b.page));
}

function intOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numOrNull(value: unknown): number | null {
  return intOrNull(value);
}

function addKnown(left: number | null, right: number | null): number | null {
  if (left == null && right == null) return null;
  return (left ?? 0) + (right ?? 0);
}

function sumKnown(values: Array<number | null>): number | null {
  if (!values.length || values.every((value) => value == null)) return null;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function ratio(clicks: number | null, impressions: number | null): number | null {
  if (clicks == null || impressions == null || impressions === 0) return null;
  return clicks / impressions;
}

export { GSC_AI_AVAILABLE_FROM };
