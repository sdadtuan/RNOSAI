import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoMonthlyReportRepository, NarrativeItem, CustomerSites } from './seo-monthly-report.repository';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { SeoGa4ReportService } from './seo-ga4-report.service';
import { seoContentAuditDetailEnabled, seoGa4ReportEnabled } from './seo-report-flags';
import { SeoContentAuditService } from './seo-content-audit.service';
import { SeoReportNarrativeService, NarrativeResult, snapshotHasData } from './seo-report-narrative.service';
import { buildFieldValues } from './seo-monthly-report.fields';
import { renderMonthlyReportPdf, planMonthlyPdf } from './seo-report-pdf';
import { FieldMap, fillSeoReportTemplate } from './seo-report-xlsx';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { MonthlySnapshot, NarrativeSections, NarrativeState } from './seo-monthly-report.types';
import { buildSnapshot, parseMonth, previousMonth, sanitizeNarrative, snapshotHash } from './seo-monthly-report.util';

function assetRoots(): string[] {
  return [
    join(__dirname, '../assets/seo-report'),
    join(__dirname, '../../assets/seo-report'),
    join(process.cwd(), 'src/assets/seo-report'),
    join(process.cwd(), 'assets/seo-report'),
  ];
}

export function resolveReportAsset(name: string, roots = assetRoots()): string {
  const found = roots.map((root) => join(root, name)).find((path) => existsSync(path));
  if (!found) throw new Error(`Thiếu file ${name}. Thư mục assets/seo-report không có trong bản build.`);
  return found;
}

export function slugify(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'khach-hang';
}

export interface MonthlyContext {
  snapshot: MonthlySnapshot;
  customer: CustomerSites;
  state: NarrativeState;
  /** True when an approved narrative exists and was written for exactly this snapshot. */
  narrativeValid: boolean;
  staleReason: 'not_approved' | 'snapshot_changed' | null;
  unverifiedNumbers: string[];
}

@Injectable()
export class SeoMonthlyReportService {
  constructor(
    private readonly repo: SeoMonthlyReportRepository,
    private readonly narrative: SeoReportNarrativeService,
    private readonly agent: SeoAgentRepository,
    @Optional() private readonly indexing?: SeoGscIndexService,
    @Optional() private readonly ga4Report?: SeoGa4ReportService,
    @Optional() private readonly contentAudit?: SeoContentAuditService,
  ) {}

  private parse(month: string) {
    const period = parseMonth(month);
    if (!period) throw new BadRequestException({ error: 'invalid_month', message: 'month phải có dạng YYYY-MM' });
    return period;
  }

  private checkScope(customer: CustomerSites, scope: ClientScope): void {
    if (!scope.restricted) return;
    if (!customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
  }

  async snapshotFor(customerId: string, month: string, scope: ClientScope): Promise<{ snapshot: MonthlySnapshot; customer: CustomerSites }> {
    const period = this.parse(month);
    const customer = await this.repo.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'customer_not_found' });
    this.checkScope(customer, scope);
    const siteIds = customer.sites.map((s) => s.id);
    const [current, previous] = await Promise.all([
      this.repo.loadMonth(customerId, siteIds, period),
      this.repo.loadMonth(customerId, siteIds, previousMonth(period)),
    ]);
    if (this.indexing) {
      const currentIndex = await this.indexing.reportKpis(customerId, period.month);
      const previousPeriod = previousMonth(period);
      const previousIndex = await this.indexing.reportKpis(customerId, previousPeriod.month);
      current.sitemapPages = currentIndex.sitemapPages;
      current.indexedPages = currentIndex.indexedPages;
      current.kpi11Note = currentIndex.sitemapReason;
      current.kpi12Note = currentIndex.indexedReason;
      previous.sitemapPages = previousIndex.sitemapPages;
      previous.indexedPages = previousIndex.indexedPages;
    }
    if (this.ga4Report && seoGa4ReportEnabled()) {
      current.ga4 = await this.ga4Report.readForCustomer(customerId, period.month);
    }
    if (this.contentAudit && seoContentAuditDetailEnabled()) {
      current.content = await this.contentAudit.readForCustomer(customerId, period.month);
    }
    const snapshot = buildSnapshot({
      customer: {
        id: customerId,
        name: customer.name,
        domain: customer.sites.map((s) => s.domain).filter(Boolean).join(', ') || null,
        accountManager: null,
      },
      period,
      current,
      previous,
    });
    return { snapshot, customer };
  }

  private stateFrom(items: NarrativeItem[]): NarrativeState {
    const approved = items.find((row) => row.status === 'approved');
    if (approved) {
      const payload = approved.payload;
      return {
        kind: 'approved',
        itemId: approved.id,
        version: approved.version,
        sections: sanitizeNarrative(payload.sections),
        snapshotHash: String(payload.snapshot_hash ?? ''),
      };
    }
    const latest = items[0];
    if (!latest) return { kind: 'none' };
    if (latest.status === 'pending') return { kind: 'pending', itemId: latest.id, version: latest.version };
    return { kind: latest.status === 'rejected' ? 'rejected' : 'expired', itemId: latest.id, version: latest.version };
  }

  async context(customerId: string, month: string, scope: ClientScope): Promise<MonthlyContext> {
    const { snapshot, customer } = await this.snapshotFor(customerId, month, scope);
    const items = await this.repo.listNarratives(customerId, snapshot.period.month);
    const state = this.stateFrom(items);
    const hash = snapshotHash(snapshot);
    const valid = state.kind === 'approved' && state.snapshotHash === hash;
    const shown = items.find((row) => row.status === 'pending') ?? items[0];
    const unverified = Array.isArray(shown?.payload.unverified_numbers) ? (shown.payload.unverified_numbers as unknown[]).map(String) : [];
    return {
      snapshot,
      customer,
      state,
      narrativeValid: valid,
      staleReason: valid ? null : state.kind === 'approved' ? 'snapshot_changed' : 'not_approved',
      unverifiedNumbers: unverified,
    };
  }

  async status(customerId: string, month: string, scope: ClientScope) {
    const ctx = await this.context(customerId, month, scope);
    const k = ctx.snapshot.kpis;
    return {
      month: ctx.snapshot.period.month,
      customer: ctx.snapshot.customer,
      has_data: snapshotHasData(ctx.snapshot),
      narrative: {
        state: ctx.state.kind,
        item_id: ctx.state.kind === 'none' ? null : ctx.state.itemId,
        version: ctx.state.kind === 'none' ? null : ctx.state.version,
        valid_for_current_data: ctx.narrativeValid,
        stale_reason: ctx.staleReason,
        unverified_numbers: ctx.unverifiedNumbers,
      },
      pdf_ready: ctx.narrativeValid,
      kpis: k,
      previous_kpis: ctx.snapshot.previousKpis,
      gsc_windows: ctx.snapshot.gscWindows,
    };
  }

  async generateNarrative(customerId: string, month: string, scope: ClientScope, actor: string | null): Promise<NarrativeResult> {
    const { snapshot, customer } = await this.snapshotFor(customerId, month, scope);
    const clientId = customer.sites.find((s) => s.clientId)?.clientId ?? null;
    return this.narrative.generate({ customerId, clientId, customerName: customer.name, snapshot, actor });
  }

  private narrativeForFiles(ctx: MonthlyContext): NarrativeState {
    return ctx.narrativeValid ? ctx.state : ctx.state.kind === 'approved' ? { kind: 'pending', itemId: ctx.state.itemId, version: ctx.state.version } : ctx.state;
  }

  async exportExcel(customerId: string, month: string, scope: ClientScope, preparedBy: string | null): Promise<{ buffer: Buffer; filename: string; stats: Awaited<ReturnType<typeof fillSeoReportTemplate>>['stats'] }> {
    const ctx = await this.context(customerId, month, scope);
    const template = readFileSync(resolveReportAsset('seo-report-template.xlsx'));
    const fieldMap = JSON.parse(readFileSync(resolveReportAsset('field-map.json'), 'utf8')) as FieldMap;
    const values = buildFieldValues(ctx.snapshot, this.narrativeForFiles(ctx), { preparedBy, generatedAt: new Date() });
    const { buffer, stats } = await fillSeoReportTemplate(template, fieldMap, values);
    return { buffer, stats, filename: `bao-cao-seo_${slugify(ctx.snapshot.customer.name ?? '')}_${ctx.snapshot.period.month}.xlsx` };
  }

  /** The customer PDF is only produced from an approved narrative that was written for exactly this data. */
  async exportPdf(customerId: string, month: string, scope: ClientScope): Promise<{ buffer: Buffer; filename: string }> {
    const ctx = await this.context(customerId, month, scope);
    if (!ctx.narrativeValid || ctx.state.kind !== 'approved') {
      throw new ConflictException({
        error: 'narrative_not_approved',
        reason: ctx.staleReason ?? 'not_approved',
        message: ctx.staleReason === 'snapshot_changed'
          ? 'Số liệu đã thay đổi sau khi nhận xét được duyệt. Hãy tạo và duyệt lại nhận xét.'
          : 'Nhận xét báo cáo chưa được duyệt.',
      });
    }
    const buffer = await renderMonthlyReportPdf(planMonthlyPdf(ctx.snapshot, ctx.state.sections));
    return { buffer, filename: `bao-cao-seo_${slugify(ctx.snapshot.customer.name ?? '')}_${ctx.snapshot.period.month}.pdf` };
  }

  /** Staff edit a draft while it is still pending. The numbers are checked again against current data. */
  async editDraft(itemId: string, body: unknown, scope: ClientScope, actor: string | null, actorUserId: string | null) {
    const item = await this.agent.getItem(itemId);
    if (!item) throw new NotFoundException({ error: 'item_not_found' });
    if (!assertClientAllowed(item.client_id, scope)) throw new ForbiddenException({ error: 'client_scope_denied' });
    if (item.proposal_type !== 'report_narrative') throw new BadRequestException({ error: 'not_report_narrative' });
    if (item.status !== 'pending') throw new ConflictException({ error: 'item_not_pending' });
    const month = String(item.payload_json.report_month ?? '');
    const { snapshot } = await this.snapshotFor(String(item.customer_id), month, scope);
    const sections: NarrativeSections = sanitizeNarrative((body as { sections?: unknown } | null)?.sections ?? body);
    const unverified = this.narrative.verify(sections, snapshot);
    const updated = await this.repo.updateDraft(itemId, {
      sections,
      unverifiedNumbers: unverified,
      snapshotHash: snapshotHash(snapshot),
      summary: sections.summary_lines[0] ?? null,
      actor,
      actorUserId,
    });
    if (!updated) throw new ConflictException({ error: 'item_not_pending' });
    return { id: itemId, sections, unverified_numbers: unverified };
  }
}
