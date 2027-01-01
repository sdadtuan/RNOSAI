import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { SeoHttp } from './seo-http';
import { SEO_ENV_KEYS, SeoEnv } from './seo-providers';
import { DATAFORSEO_USD_PER_TASK } from './seo-pricing';
import { seoTrendsEnabled } from './seo-report-flags';
import { isSeoReportPeriod } from './seo-report-inputs.flag';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { assertCompareLabel, defaultCompare, parseTrendsCsv, parseTrendsSeries, trendsSeriesFromManual, trendsWindow } from './seo-trends';

function trendsResponseCost(body: string): number | null {
  try {
    const json = JSON.parse(body) as { cost?: unknown; tasks?: Array<{ cost?: unknown }> };
    const parsed = Number(json.tasks?.[0]?.cost ?? json.cost);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
import { BudgetGate } from './seo-backlinks.service';

@Injectable()
export class SeoTrendsService implements OnModuleDestroy {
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

  private assertEnabled(): void {
    if (!seoTrendsEnabled()) throw new NotFoundException({ error: 'seo_trends_disabled', flag: 'SEO_TRENDS_ENABLED' });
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
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    return this.readStored(customerId, period);
  }
  async readTrendsForReport(customerId: string, period: string, scope: ClientScope) {
    return this.readForCustomer(customerId, period, scope);
  }

  async readStored(customerId: string, period: string) {
    const ready = await this.db().query(`SELECT to_regclass('public.seo_trends_snapshots') AS name`);
    if (!ready.rows[0]?.name) return { customerId, period, reason: 'bảng trends chưa có', snapshot: null, manualInputs: [] };
    const snap = await this.db().query(
      `SELECT keywords, series_json, compare_period_label, compare_from::text, compare_to::text, region, source, fetched_at::text, manual_input_id::text
         FROM seo_trends_snapshots WHERE customer_id = $1::bigint AND period = $2
         ORDER BY fetched_at DESC`,
      [customerId, period],
    );
    const manuals = (await this.inputs.listManualInputs({ customerId, period, inputType: 'trends_csv' }));
    const approvedIds = new Set(manuals.filter((row) => row.approval_status === 'approved').map((row) => row.id));
    const chosen = snap.rows.find((row) => row.source !== 'csv' || (row.manual_input_id && approvedIds.has(String(row.manual_input_id))));
    if (!chosen) {
      const status = (await this.inputs.listSourceStatus(customerId, period)).find((row) => row.source === 'dataforseo_trends');
      return {
        customerId, period,
        reason: status?.status === 'vượt ngân sách' ? 'vượt ngân sách' : 'chưa có dữ liệu Trends',
        snapshot: null,
        manualInputs: manuals.map((row) => ({ id: row.id, approval_status: row.approval_status, entered_by: row.entered_by, entered_at: row.entered_at })),
      };
    }
    const row = chosen;
    return {
      customerId,
      period,
      reason: null,
      snapshot: {
        keywords: row.keywords,
        series: row.series_json,
        compare_period_label: String(row.compare_period_label),
        compare_from: row.compare_from,
        compare_to: row.compare_to,
        region: String(row.region),
        source: String(row.source),
        manual_label: row.source === 'csv' ? 'nhập tay' : null,
        fetched_at: String(row.fetched_at),
      },
      manualInputs: manuals.map((item) => ({ id: item.id, approval_status: item.approval_status, entered_by: item.entered_by, entered_at: item.entered_at })),
    };
  }

  async runJob(input: { customerId: string; period: string; keywords: string[]; compareLabel?: string; env: SeoEnv; http: SeoHttp; budget?: BudgetGate }) {
    if (!seoTrendsEnabled()) return { status: 'tắt cờ', reason: 'SEO_TRENDS_ENABLED', costUsd: 0 };
    const ready = await this.db().query(`SELECT to_regclass('public.seo_trends_snapshots') AS name`);
    if (!ready.rows[0]?.name) return { status: 'lỗi nguồn', reason: 'bảng trends chưa có', costUsd: 0 };
    const compare = input.compareLabel?.trim() ? { label: input.compareLabel.trim(), from: null as string | null, to: null as string | null } : defaultCompare(input.period);
    if (!compare) return { status: 'lỗi nguồn', reason: 'kỳ không hợp lệ', costUsd: 0 };
    try { assertCompareLabel(compare.label); } catch { return { status: 'lỗi nguồn', reason: 'thiếu kỳ so sánh', costUsd: 0 }; }
    let keywords = input.keywords.slice(0, 5);
    if (!keywords.length) {
      const site = await this.db().query(
        `SELECT id FROM seo_agent_sites WHERE customer_id = $1::bigint AND active ORDER BY created_at LIMIT 1`,
        [input.customerId],
      );
      if (site.rows[0]) {
        const tracked = await this.db().query(
          `SELECT keyword FROM seo_agent_rank_keywords WHERE site_id = $1::uuid AND active ORDER BY priority, keyword LIMIT 5`,
          [site.rows[0].id],
        );
        keywords = tracked.rows.map((row) => String(row.keyword));
      }
    }
    if (!keywords.length) return { status: 'lỗi nguồn', reason: 'chưa có từ khoá', costUsd: 0 };
    const gate = input.budget ? await input.budget(DATAFORSEO_USD_PER_TASK) : { allow: true };
    if (!gate.allow) {
      await this.inputs.upsertSourceStatus({ customerId: input.customerId, period: input.period, source: 'dataforseo_trends', status: 'vượt ngân sách', reason: gate.reason || 'vượt ngân sách' });
      return { status: 'vượt ngân sách', reason: 'vượt ngân sách', costUsd: 0 };
    }
    const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
    const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
    let series: unknown[] | null = null;
    let costUsd = 0;
    if (login && password) {
      try {
        const window = trendsWindow(input.period);
        const response = await input.http({
          url: 'https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live',
          method: 'POST',
          headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
          body: JSON.stringify([{ keywords, location_code: 2704, language_code: 'vi', date_from: window?.date_from, date_to: window?.date_to }]),
          timeoutMs: 20000,
        });
        costUsd = trendsResponseCost(response.body) ?? DATAFORSEO_USD_PER_TASK;
        if (gate.settle) await gate.settle(costUsd);
        if (response.status < 400) series = parseTrendsSeries(response.body);
      } catch {
        if (gate.release) await gate.release();
        series = null;
      }
    } else if (gate.release) {
      await gate.release();
    }
    if (series) {
      await this.saveSnapshot(input.customerId, input.period, keywords, series, compare, 'dataforseo', null);
      await this.inputs.upsertSourceStatus({ customerId: input.customerId, period: input.period, source: 'dataforseo_trends', status: 'ok', reason: '' });
      return { status: 'ok', reason: '', costUsd };
    }
    const approved = (await this.inputs.listManualInputs({ customerId: input.customerId, period: input.period, inputType: 'trends_csv' }))
      .find((row) => row.approval_status === 'approved');
    if (approved) {
      const label = compareLabelFromManual(approved.value_json) || compare.label;
      await this.saveSnapshot(input.customerId, input.period, keywords, trendsSeriesFromManual(approved.value_json), { label, from: compare.from, to: compare.to }, 'csv', approved.id);
      await this.inputs.upsertSourceStatus({ customerId: input.customerId, period: input.period, source: 'dataforseo_trends', status: 'ok', reason: 'dùng CSV đã duyệt' });
      return { status: 'ok', reason: 'csv', costUsd };
    }
    await this.inputs.upsertSourceStatus({ customerId: input.customerId, period: input.period, source: 'dataforseo_trends', status: 'lỗi nguồn', reason: 'Trends lỗi và chưa có CSV đã duyệt' });
    return { status: 'lỗi nguồn', reason: 'Trends lỗi và chưa có CSV đã duyệt', costUsd };
  }

  private async saveSnapshot(customerId: string, period: string, keywords: string[], series: unknown, compare: { label: string; from: string | null; to: string | null }, source: 'dataforseo' | 'csv', manualId: string | null) {
    await this.db().query(
      `INSERT INTO seo_trends_snapshots
         (customer_id, period, keywords, series_json, compare_period_label, compare_from, compare_to, region, source, manual_input_id)
       VALUES ($1::bigint, $2, $3::text[], $4::jsonb, $5, $6::date, $7::date, 'VN', $8, $9::uuid)`,
      [customerId, period, keywords, JSON.stringify(series), compare.label, compare.from, compare.to, source, manualId],
    );
  }

  async importCsv(body: Record<string, unknown>, scope: ClientScope, actor: string) {
    this.assertEnabled();
    const customerId = String(body.customer_id ?? '');
    const period = String(body.period ?? '');
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    try { assertCompareLabel(String(body.compare_period_label ?? '')); } catch { throw new BadRequestException({ error: 'compare_period_required' }); }
    await this.assertCustomer(customerId, scope);
    const series = parseTrendsCsv(String(body.csv ?? ''));
    if (!series.length) throw new BadRequestException({ error: 'csv_empty' });
    return this.inputs.insertManualInput({
      customerId, period, inputType: 'trends_csv',
      valueJson: { series, compare_period_label: String(body.compare_period_label) },
      fileName: body.file_name ? String(body.file_name) : null,
      note: 'nhập tay',
      actor,
    });
  }

  async decideCsv(id: string, decision: 'approved' | 'rejected', scope: ClientScope, actor: string, position: string | null) {
    this.assertEnabled();
    assertAutomationApprover(position, 'ceo_or_mkl_required');
    const current = await this.inputs.getManualInput(id);
    if (!current || current.input_type !== 'trends_csv') throw new NotFoundException({ error: 'manual_input_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    const decided = await this.inputs.decideManualInput(id, decision, actor);
    if (decision === 'approved' && decided) await this.writeApprovedCsv(decided);
    return decided;
  }

  private async writeApprovedCsv(row: { id: string; customer_id: string; period: string; value_json: unknown; approval_status: string }) {
    if (row.approval_status !== 'approved') return;
    const ready = await this.db().query(`SELECT to_regclass('public.seo_trends_snapshots') AS name`);
    if (!ready.rows[0]?.name) return;
    const series = trendsSeriesFromManual(row.value_json);
    if (!series.length) return;
    const label = compareLabelFromManual(row.value_json);
    if (!label) return;
    const keywords = [...new Set(series.map((item) => item.keyword))].slice(0, 5);
    await this.saveSnapshot(row.customer_id, row.period, keywords, series, { label, from: null, to: null }, 'csv', row.id);
  }
}

function compareLabelFromManual(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return String((value as { compare_period_label?: unknown }).compare_period_label ?? '').trim();
}
