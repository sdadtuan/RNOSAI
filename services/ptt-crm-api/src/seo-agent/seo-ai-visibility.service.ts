import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { seoAiOverviewEnabled, seoAiVisibilityEnabled, seoGscAiEnabled } from './seo-report-flags';
import { previousSeoReportPeriod } from './seo-report-period';
import { parseMonth } from './seo-monthly-report.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoGscAiService } from './seo-gsc-ai.service';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { isSeoReportPeriod } from './seo-report-inputs.flag';

const SCREENSHOT = 'ai_overview_screenshot';
const ENGINES = ['openai', 'gemini', 'perplexity'] as const;

export interface ScreenshotFields {
  query: string;
  captured_on: string;
  has_ai_overview: boolean;
  brand_mentioned: boolean;
  competitors_mentioned: string[];
  cited_urls: string[];
}

@Injectable()
export class SeoAiVisibilityService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly inputs: SeoReportInputsRepository,
    private readonly monthly: SeoMonthlyReportRepository,
    private readonly gscAi: SeoGscAiService,
    private readonly overview: SeoAiOverviewService,
  ) {}

  private db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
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

  async readForCustomer(customerId: string, period: string, platform: string, scope: ClientScope) {
    await this.assertCustomer(customerId, scope);
    return this.readAiVisibilityForReport(customerId, period, platform);
  }

  /** Shared by MH14 and the monthly-report reader. Reads stored CRM rows only. */
  async readAiVisibilityForReport(customerId: string, periodRaw: string, platformRaw = '') {
    const period = periodRaw.trim() || previousSeoReportPeriod();
    if (!seoAiVisibilityEnabled()) {
      return {
        customerId,
        period,
        tabVisible: false,
        gscAi: missingBlock('gsc_ai', 'tắt cờ'),
        aiOverview: missingBlock('ai_overview', 'tắt cờ'),
        wf05: missingBlock('wf05', 'tắt cờ'),
      };
    }
    const platform = platformRaw.trim().toLowerCase();
    const gscAi = seoGscAiEnabled()
      ? await this.gscAi.readGscAiForReport(customerId, period)
      : missingBlock('gsc_ai', 'tắt cờ');
    const aiOverview = seoAiOverviewEnabled()
      ? await this.overview.readAiOverviewForReport(customerId, period)
      : missingBlock('ai_overview', 'tắt cờ');
    const wf05 = await this.readWf05(customerId, period, platform);
    const screenshots = seoAiOverviewEnabled() ? await this.listScreenshots(customerId, period) : [];
    return { customerId, period, tabVisible: true, gscAi, aiOverview, wf05, screenshots };
  }

  async createScreenshot(
    body: { customer_id?: string; period?: string; file_name?: string; value_json?: unknown; note?: string },
    scope: ClientScope,
    actor: string,
  ) {
    if (!seoAiOverviewEnabled()) throw new NotFoundException({ error: 'seo_ai_overview_disabled', flag: 'SEO_AI_OVERVIEW_ENABLED' });
    const customerId = String(body.customer_id ?? '');
    const period = String(body.period ?? '');
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    await this.assertCustomer(customerId, scope);
    const fields = parseScreenshot(body.value_json);
    const fileName = String(body.file_name ?? '').trim();
    if (!fileName) throw new BadRequestException({ error: 'file_name_required' });
    const row = await this.inputs.insertManualInput({
      customerId,
      period,
      inputType: SCREENSHOT,
      valueJson: fields,
      fileName,
      note: String(body.note ?? ''),
      actor,
    });
    return { ...row, manual_label: 'nhập tay' };
  }

  async decideScreenshot(
    id: string,
    decision: 'approved' | 'rejected',
    scope: ClientScope,
    actor: string,
    positionCode: string | null,
  ) {
    if (!seoAiOverviewEnabled()) throw new NotFoundException({ error: 'seo_ai_overview_disabled', flag: 'SEO_AI_OVERVIEW_ENABLED' });
    assertAutomationApprover(positionCode, 'ceo_or_mkl_required');
    const current = await this.inputs.getManualInput(id);
    if (!current) throw new NotFoundException({ error: 'manual_input_not_found' });
    if (current.input_type !== SCREENSHOT) throw new BadRequestException({ error: 'not_ai_overview_screenshot' });
    await this.assertCustomer(current.customer_id, scope);
    if (current.approval_status === 'approved' && decision === 'rejected') {
      await this.hideScreenshotSnapshot(id);
      const withdrawn = await this.inputs.decideManualInput(id, 'rejected', actor);
      if (!withdrawn) throw new NotFoundException({ error: 'manual_input_not_found' });
      return { ...withdrawn, manual_label: 'nhập tay' };
    }
    if (current.approval_status !== 'pending') throw new BadRequestException({ error: 'manual_input_not_pending' });
    if (decision === 'approved') {
      const fields = parseScreenshot(current.value_json);
      await this.writeScreenshotCheck(current, fields, actor);
    } else {
      await this.hideScreenshotSnapshot(id);
    }
    const row = await this.inputs.decideManualInput(id, decision, actor);
    if (!row) throw new NotFoundException({ error: 'manual_input_not_found' });
    return { ...row, manual_label: 'nhập tay' };
  }

  async hideScreenshotSnapshot(id: string): Promise<void> {
    await this.deleteScreenshotCheck(id);
  }

  private async listScreenshots(customerId: string, period: string) {
    try {
      const rows = await this.inputs.listManualInputs({ customerId, period, inputType: SCREENSHOT });
      return rows.map((row) => ({
        id: row.id,
        approval_status: row.approval_status,
        entered_by: row.entered_by,
        entered_at: row.entered_at,
        file_name: row.file_name,
        value_json: row.value_json,
        manual_label: 'nhập tay',
      }));
    } catch {
      return [];
    }
  }

  private async writeScreenshotCheck(
    current: { id: string; customer_id: string; period: string; entered_by: string; entered_at: string },
    fields: ScreenshotFields,
    actor: string,
  ): Promise<void> {
    const ready = await this.db().query(`SELECT to_regclass('public.seo_ai_overview_checks') AS name`);
    if (!ready.rows[0]?.name) throw new BadRequestException({ error: 'seo_ai_overview_table_missing' });
    const site = await this.db().query(
      `SELECT id::text FROM seo_agent_sites WHERE customer_id = $1::bigint AND active IS TRUE ORDER BY created_at LIMIT 1`,
      [current.customer_id],
    );
    const siteId = site.rows[0]?.id ? String(site.rows[0].id) : '';
    if (!siteId) throw new BadRequestException({ error: 'seo_site_missing' });
    await this.db().query(`DELETE FROM seo_ai_overview_checks WHERE manual_input_id = $1::uuid`, [current.id]);
    await this.db().query(
      `INSERT INTO seo_ai_overview_checks
         (customer_id, site_id, period, query, checked_at, has_ai_overview, brand_mentioned, brand_cited,
          competitors_mentioned, cited_urls, cited_domains, location_code, language_code, device,
          source, manual_input_id, entered_by, entered_at, cost_usd)
       VALUES ($1::bigint, $2::uuid, $3, $4, $5::timestamptz, $6, $7, NULL, $8::jsonb, $9::text[], '{}',
               NULL, NULL, NULL, 'screenshot', $10::uuid, $11, $12::timestamptz, NULL)`,
      [
        current.customer_id,
        siteId,
        current.period,
        fields.query,
        `${fields.captured_on}T00:00:00+07:00`,
        fields.has_ai_overview,
        fields.brand_mentioned,
        JSON.stringify(fields.competitors_mentioned),
        fields.cited_urls,
        current.id,
        current.entered_by || actor,
        current.entered_at,
      ],
    );
  }

  private async deleteScreenshotCheck(id: string): Promise<void> {
    const ready = await this.db().query(`SELECT to_regclass('public.seo_ai_overview_checks') AS name`);
    if (!ready.rows[0]?.name) return;
    await this.db().query(`DELETE FROM seo_ai_overview_checks WHERE manual_input_id = $1::uuid AND source = 'screenshot'`, [id]);
  }

  private async readWf05(customerId: string, period: string, platform: string) {
    const month = parseMonth(period);
    if (!month) return { ...missingBlock('wf05', 'kỳ không hợp lệ'), engines: [] };
    const ready = await this.db().query(`SELECT to_regclass('public.seo_agent_geo_results') AS name`);
    if (!ready.rows[0]?.name) return { ...missingBlock('wf05', 'bảng WF05 chưa có'), engines: [] };
    const rows = await this.db().query(
      `SELECT r.engine, r.brand_mentioned, r.brand_position, r.own_domain_cited,
              r.citation_urls, r.citation_domains, r.competitors_mentioned, r.ran_at::text, p.prompt_text
         FROM seo_agent_geo_results r
         JOIN seo_agent_sites s ON s.id = r.site_id
         LEFT JOIN seo_agent_geo_prompts p ON p.id = r.prompt_id
        WHERE s.customer_id = $1::bigint
          AND (r.ran_at AT TIME ZONE 'Asia/Saigon')::date >= $2::date
          AND (r.ran_at AT TIME ZONE 'Asia/Saigon')::date <= $3::date
        ORDER BY r.ran_at`,
      [customerId, month.fromDate, month.toDate],
    );
    const filtered = rows.rows.filter((row) => !platform || String(row.engine) === platform);
    if (!filtered.length) {
      return { ...missingBlock('wf05', 'chưa có kết quả WF05 trong kỳ'), engines: [], note: 'WF05 khác nguồn với GSC AI và AI Overview' };
    }
    const engines = ENGINES.filter((engine) => !platform || engine === platform).map((engine) => {
      const items = filtered.filter((row) => String(row.engine) === engine);
      return {
        engine,
        results: items.length,
        brandMentioned: items.filter((row) => row.brand_mentioned === true).length,
        ownDomainCited: items.filter((row) => row.own_domain_cited === true).length,
        rows: items.map((row) => ({
          prompt: row.prompt_text == null ? null : String(row.prompt_text),
          brandMentioned: row.brand_mentioned == null ? null : row.brand_mentioned === true,
          brandPosition: row.brand_position == null ? null : Number(row.brand_position),
          ownDomainCited: row.own_domain_cited == null ? null : row.own_domain_cited === true,
          citationUrls: Array.isArray(row.citation_urls) ? row.citation_urls : [],
          competitorsMentioned: Array.isArray(row.competitors_mentioned) ? row.competitors_mentioned : [],
          ranAt: row.ran_at == null ? null : String(row.ran_at),
        })),
      };
    });
    return {
      source: 'wf05',
      missingLabel: 'Chưa có dữ liệu',
      reason: null,
      note: 'WF05 khác nguồn với GSC AI và AI Overview. GĐ3 chỉ đọc kết quả đã lưu.',
      engines,
    };
  }
}

export function parseScreenshot(raw: unknown): ScreenshotFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException({ error: 'screenshot_json_invalid' });
  const row = raw as Record<string, unknown>;
  const query = String(row.query ?? '').trim();
  const captured = String(row.captured_on ?? '').trim();
  if (!query) throw new BadRequestException({ error: 'screenshot_query_required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(captured)) throw new BadRequestException({ error: 'screenshot_date_invalid' });
  if (typeof row.has_ai_overview !== 'boolean') throw new BadRequestException({ error: 'screenshot_has_ai_overview_required' });
  if (typeof row.brand_mentioned !== 'boolean') throw new BadRequestException({ error: 'screenshot_brand_mentioned_required' });
  if (!Array.isArray(row.competitors_mentioned) || row.competitors_mentioned.some((item) => typeof item !== 'string')) {
    throw new BadRequestException({ error: 'screenshot_competitors_invalid' });
  }
  if (!Array.isArray(row.cited_urls) || row.cited_urls.some((item) => typeof item !== 'string')) {
    throw new BadRequestException({ error: 'screenshot_cited_urls_invalid' });
  }
  return {
    query,
    captured_on: captured,
    has_ai_overview: row.has_ai_overview,
    brand_mentioned: row.brand_mentioned,
    competitors_mentioned: row.competitors_mentioned.map((item) => String(item)),
    cited_urls: row.cited_urls.map((item) => String(item)),
  };
}

function missingBlock(source: string, reason: string) {
  return {
    source,
    missingLabel: 'Chưa có dữ liệu',
    reason,
    siteClicks: null,
    siteImpressions: null,
    days: [],
    pages: [],
    rows: [],
    engines: [],
    checkedQueries: 0,
    smallSample: false,
  };
}
