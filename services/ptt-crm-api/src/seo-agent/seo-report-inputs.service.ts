import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { SeoReportInputsRepository, ManualInputRow } from './seo-report-inputs.repository';
import {
  SEO_REPORT_SOURCE_STATUSES,
  isSeoReportPeriod,
  seoReportManualInputsEnabled,
} from './seo-report-inputs.flag';
import { SeoTrendsService } from './seo-trends.service';
import { SeoBacklinksService } from './seo-backlinks.service';
import { SeoAiVisibilityService } from './seo-ai-visibility.service';

const GD2_CSV_TYPES = new Set(['trends_csv', 'competitor_backlinks_csv', 'ahrefs_backlinks_csv']);
const GD3_SCREENSHOT = 'ai_overview_screenshot';

@Injectable()
export class SeoReportInputsService {
  constructor(
    private readonly repo: SeoReportInputsRepository,
    private readonly monthly: SeoMonthlyReportRepository,
    @Optional() private readonly trends?: SeoTrendsService,
    @Optional() private readonly backlinks?: SeoBacklinksService,
    @Optional() private readonly visibility?: SeoAiVisibilityService,
  ) {}

  private assertEnabled(): void {
    if (!seoReportManualInputsEnabled()) {
      throw new NotFoundException({ error: 'seo_report_manual_inputs_disabled', flag: 'SEO_REPORT_MANUAL_INPUTS_ENABLED' });
    }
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

  private assertId(id: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new BadRequestException({ error: 'invalid_manual_input_id' });
    }
  }

  /**
   * Customer-facing report values. Only approved rows. The monthly Excel/PDF still ignores these rows in GĐ1-A.
   * Screen list shows every status so Team SEO and CEO/MKL can review pending items.
   */
  async readManualInputsForReport(customerId: string, period: string, scope: ClientScope) {
    const rows = await this.listManualInputs({ customerId, period }, scope);
    return rows.filter((row) => row.approval_status === 'approved');
  }

  displayManualInputs(rows: Array<{ approval_status: string }>): { label: string; reason: string | null; rows: typeof rows } {
    if (rows.length === 0) return { label: 'Chưa có dữ liệu', reason: 'chưa nhập', rows };
    return { label: 'nhập tay', reason: null, rows };
  }

  async listManualInputs(query: { customerId?: string; period?: string; inputType?: string }, scope: ClientScope) {
    this.assertEnabled();
    if (query.customerId) await this.assertCustomer(query.customerId, scope);
    if (query.period && !isSeoReportPeriod(query.period)) throw new BadRequestException({ error: 'invalid_period' });
    const rows = await this.repo.listManualInputs(query);
    const visible: ManualInputRow[] = [];
    for (const row of rows) {
      try {
        await this.assertCustomer(row.customer_id, scope);
        visible.push(row);
      } catch (err) {
        if (err instanceof ForbiddenException || err instanceof NotFoundException) continue;
        throw err;
      }
    }
    return visible.map((row) => ({ ...row, manual_label: 'nhập tay' }));
  }

  async createManualInput(
    body: { customer_id?: string; period?: string; input_type?: string; value_json?: unknown; file_name?: string | null; note?: string },
    scope: ClientScope,
    actor: string,
  ) {
    this.assertEnabled();
    const customerId = String(body.customer_id ?? '');
    const period = String(body.period ?? '');
    const inputType = String(body.input_type ?? '').trim();
    if (!inputType) throw new BadRequestException({ error: 'input_type_required' });
    if (GD2_CSV_TYPES.has(inputType)) throw new BadRequestException({ error: 'gd2_csv_use_gd2_screen' });
    if (inputType === GD3_SCREENSHOT) throw new BadRequestException({ error: 'gd3_screenshot_use_mh14' });
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    await this.assertCustomer(customerId, scope);
    const row = await this.repo.insertManualInput({
      customerId,
      period,
      inputType,
      valueJson: body.value_json ?? {},
      fileName: body.file_name ? String(body.file_name) : null,
      note: String(body.note ?? ''),
      actor,
    });
    return { ...row, manual_label: 'nhập tay' };
  }

  async updateManualInput(
    id: string,
    body: { value_json?: unknown; file_name?: string | null; note?: string },
    scope: ClientScope,
    actor: string,
  ) {
    this.assertEnabled();
    this.assertId(id);
    const current = await this.repo.getManualInput(id);
    if (!current) throw new NotFoundException({ error: 'manual_input_not_found' });
    if (current.input_type === GD3_SCREENSHOT) throw new BadRequestException({ error: 'gd3_screenshot_use_mh14' });
    await this.assertCustomer(current.customer_id, scope);
    const row = await this.repo.updateManualInput(id, {
      valueJson: body.value_json ?? current.value_json,
      fileName: body.file_name === undefined ? current.file_name : body.file_name,
      note: body.note === undefined ? current.note : String(body.note),
      actor,
    });
    if (!row) throw new NotFoundException({ error: 'manual_input_not_found' });
    return { ...row, manual_label: 'nhập tay' };
  }

  async decideManualInput(id: string, decision: 'approved' | 'rejected', scope: ClientScope, actor: string, positionCode: string | null) {
    this.assertEnabled();
    this.assertId(id);
    assertAutomationApprover(positionCode, 'ceo_or_mkl_required');
    const current = await this.repo.getManualInput(id);
    if (!current) throw new NotFoundException({ error: 'manual_input_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    if (current.input_type === 'trends_csv') {
      if (!this.trends) throw new BadRequestException({ error: 'gd2_csv_use_gd2_screen' });
      const row = await this.trends.decideCsv(id, decision, scope, actor, positionCode);
      if (!row) throw new NotFoundException({ error: 'manual_input_not_found' });
      return { ...row, manual_label: 'nhập tay' };
    }
    if (current.input_type === 'competitor_backlinks_csv' || current.input_type === 'ahrefs_backlinks_csv') {
      if (!this.backlinks) throw new BadRequestException({ error: 'gd2_csv_use_gd2_screen' });
      const row = await this.backlinks.decideCsv(id, decision, scope, actor, positionCode);
      if (!row) throw new NotFoundException({ error: 'manual_input_not_found' });
      return { ...row, manual_label: 'nhập tay' };
    }
    if (current.input_type === GD3_SCREENSHOT) {
      if (!this.visibility) throw new BadRequestException({ error: 'gd3_screenshot_use_mh14' });
      return this.visibility.decideScreenshot(id, decision, scope, actor, positionCode);
    }
    const row = await this.repo.decideManualInput(id, decision, actor);
    if (!row) throw new NotFoundException({ error: 'manual_input_not_found' });
    return { ...row, manual_label: 'nhập tay' };
  }

  async listSourceStatus(customerId: string, period: string, scope: ClientScope) {
    this.assertEnabled();
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    await this.assertCustomer(customerId, scope);
    return this.repo.listSourceStatus(customerId, period);
  }

  async upsertSourceStatus(
    body: { customer_id?: string; period?: string; source?: string; status?: string; reason?: string },
    scope: ClientScope,
  ) {
    this.assertEnabled();
    const customerId = String(body.customer_id ?? '');
    const period = String(body.period ?? '');
    const source = String(body.source ?? '').trim();
    const status = String(body.status ?? '');
    if (!source) throw new BadRequestException({ error: 'source_required' });
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    if (!(SEO_REPORT_SOURCE_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException({ error: 'invalid_source_status' });
    }
    await this.assertCustomer(customerId, scope);
    return this.repo.upsertSourceStatus({
      customerId,
      period,
      source,
      status,
      reason: String(body.reason ?? ''),
    });
  }
}
