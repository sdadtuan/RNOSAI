import { refreshSeoFlags } from './seo-flag-overlay';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoMonthlyReportService } from './seo-monthly-report.service';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { SeoGa4ReportService } from './seo-ga4-report.service';
import { SeoContentAuditService } from './seo-content-audit.service';
import { SeoReportInputsService } from './seo-report-inputs.service';
import { SeoCompetitorProfilesService } from './seo-competitor-profiles.service';
import { SeoBacklinksService } from './seo-backlinks.service';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';
import { SeoTrendsService } from './seo-trends.service';
import { SeoRankDepthService } from './seo-rank-depth.service';
import { SeoAiVisibilityService } from './seo-ai-visibility.service';
import { allowedNumberKeys, findUnverifiedNumbers } from './seo-monthly-report.util';
import { seoReportFullEnabled } from './seo-report-flags';
import { previousSeoReportPeriod, seoReportMonthPeriod } from './seo-report-period';
import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { fullSnapshotHash } from './seo-report-full.hash';
import { SeoReportFullRepository } from './seo-report-full.repository';
import { FullReportSnapshot, SnapshotVersionRow } from './seo-report-full.types';
import { buildFullReportModel } from './seo-report-full.model';
import { hasBlockingFailure, reconcileReport, ReconcileResult } from './seo-report-reconcile';
import { renderFullReportPdf } from './seo-report-full.render';
import { isFirstThreeWeekdaysOfMonth } from './seo-report-full.schedule';

const OPEN: ClientScope = { restricted: false, allowedClientIds: [] };

@Injectable()
export class SeoReportFullService {
  constructor(
    private readonly repo: SeoReportFullRepository,
    private readonly monthlyRepo: SeoMonthlyReportRepository,
    private readonly monthly: SeoMonthlyReportService,
    private readonly indexing: SeoGscIndexService,
    private readonly ga4: SeoGa4ReportService,
    private readonly content: SeoContentAuditService,
    private readonly inputs: SeoReportInputsService,
    private readonly profiles: SeoCompetitorProfilesService,
    private readonly backlinks: SeoBacklinksService,
    private readonly metrics: SeoCompetitorMetricsService,
    private readonly mapping: SeoKeywordMappingService,
    private readonly trends: SeoTrendsService,
    private readonly depth: SeoRankDepthService,
    private readonly ai: SeoAiVisibilityService,
  ) {}

  enabledState() {
    if (!seoReportFullEnabled()) return { enabled: false, reason: 'SEO_REPORT_FULL_ENABLED đang tắt.' };
    return { enabled: true, reason: null };
  }

  async assertCustomer(customerId: string, scope: ClientScope): Promise<{ name: string | null }> {
    if (!/^[1-9]\d*$/.test(customerId)) throw new BadRequestException({ error: 'invalid_customer_id' });
    const customer = await this.monthlyRepo.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: customerId });
    if (scope.restricted && !customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return { name: customer.name };
  }

  resolvePeriod(period?: string): string {
    const raw = String(period ?? '').trim() || previousSeoReportPeriod();
    if (!seoReportMonthPeriod(raw)) throw new BadRequestException({ error: 'invalid_period' });
    return raw;
  }

  async schemaState() {
    const ready = await this.repo.tablesReady();
    return ready ? { ready: true, reason: null } : { ready: false, reason: 'bảng GĐ4 chưa có' };
  }

  /** Close a new draft snapshot. Reads shared CRM readers only. */
  async closeSnapshot(customerId: string, periodRaw: string | undefined, scope: ClientScope, actor: string, now = new Date()) {
    const gate = await this.guardWrite();
    if (gate) return gate;
    const period = this.resolvePeriod(periodRaw);
    const customer = await this.assertCustomer(customerId, scope);
    const data = await this.buildSnapshot(customerId, customer.name, period, scope, now);
    const hash = fullSnapshotHash(data as unknown as Record<string, unknown>);
    const checks = reconcileReport(data, buildFullReportModel(data));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const saved = await this.repo.withPeriodLock(customerId, period, (tx) => this.closeInLock(tx, customerId, period, data, hash, actor, checks));
        return { enabled: true, schemaReady: true, snapshot: saved, reconciliation: checks };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    throw new ConflictException({ error: 'report_version_conflict' });
  }

  /** Only `tx` may touch the database here. */
  private async closeInLock(
    tx: SeoReportFullRepository,
    customerId: string,
    period: string,
    data: FullReportSnapshot,
    hash: string,
    actor: string,
    checks: ReconcileResult[],
  ): Promise<SnapshotVersionRow> {
    const bounds = seoReportMonthPeriod(period)!;
    await tx.ensurePeriod({ customerId, period, periodStart: bounds.periodStart, periodEnd: bounds.periodEnd });
    return tx.closeWithReconciliation({ customerId, period, data, dataHash: hash, createdBy: actor, checks });
  }

  async buildSnapshot(customerId: string, customerName: string | null, period: string, scope: ClientScope, now = new Date()): Promise<FullReportSnapshot> {
    const bag = await this.readReaders(customerId, customerName, period, scope, now);
    return assembleFullSnapshot(bag);
  }

  async readReaders(customerId: string, customerName: string | null, period: string, scope: ClientScope, now = new Date()): Promise<SnapshotReaderBag> {
    const monthly = await this.safe(() => this.monthly.context(customerId, period, scope));
    const indexing = await this.safe(() => this.indexing.readForCustomer(customerId, period));
    const ga4 = await this.safe(() => this.ga4.readForCustomer(customerId, period));
    const content = await this.safe(() => this.content.readForCustomer(customerId, period));
    const manuals = await this.safe(() => this.inputs.readManualInputsForReport(customerId, period, scope));
    const profiles = await this.safe(() => this.profiles.readProfilesForReport(customerId, period, scope));
    const backlinks = await this.safe(() => this.backlinks.readBacklinksForReport(customerId, period, scope));
    const metrics = await this.safe(() => this.metrics.readMetricsForReport(customerId, period, scope));
    const mapping = await this.safe(() => this.mapping.readMappingForReport(customerId, period, scope));
    const trends = await this.safe(() => this.trends.readTrendsForReport(customerId, period, scope));
    const depth = await this.safe(() => this.depth.readDepthForReport(customerId, period, scope));
    const ai = await this.safe(() => this.ai.readAiVisibilityForReport(customerId, period));
    const acceptanceRows = await this.repo.listAcceptance(customerId, period, true);
    const narrativeText = narrativeTextOf(monthly.value);
    const unverified = monthly.value?.snapshot
      // Percentages are checked against every source ratio once the snapshot is assembled.
      ? findUnverifiedNumbers(narrativeText ? [narrativeText.replace(/\d[\d.,]*[ \u00a0]?%/g, ' ')] : [], allowedNumberKeys(monthly.value.snapshot))
      : [];
    return {
      customerId,
      customerName,
      period,
      closedAt: now.toISOString(),
      monthly: monthly.value?.snapshot ?? null,
      monthlyReason: monthly.reason,
      indexing: indexing.value,
      indexingReason: indexing.reason || indexing.value?.sourceReason || null,
      ga4: ga4.value,
      content: content.value,
      manuals: manuals.value,
      manualsReason: manuals.reason,
      profiles: profiles.value,
      profilesReason: profiles.reason || reasonOf(profiles.value),
      backlinks: backlinks.value,
      backlinksReason: backlinks.reason || reasonOf(backlinks.value),
      metrics: metrics.value,
      metricsReason: metrics.reason || reasonOf(metrics.value),
      mapping: mapping.value,
      mappingReason: mapping.reason || reasonOf(mapping.value),
      trends: trends.value,
      trendsReason: trends.reason || reasonOf(trends.value),
      depth: depth.value,
      depthReason: depth.reason || reasonOf(depth.value),
      ai: ai.value,
      aiReason: ai.reason,
      narrativeText,
      narrativeApproved: monthly.value?.narrativeValid === true,
      narrativeUnverified: unverified,
      acceptance: acceptanceRows.map((row) => ({
        id: row.id,
        url: row.url,
        checkItem: row.checkItem,
        passed: row.passed,
        note: row.note,
        checkedBy: row.checkedBy,
        checkedAt: row.checkedAt,
      })),
    };
  }

  async guardWrite(): Promise<{ enabled: boolean; schemaReady: boolean; reason: string } | null> {
    if (!seoReportFullEnabled()) return { enabled: false, schemaReady: false, reason: 'SEO_REPORT_FULL_ENABLED đang tắt.' };
    if (!(await this.repo.tablesReady())) return { enabled: true, schemaReady: false, reason: 'bảng GĐ4 chưa có' };
    return null;
  }

  async scheduleDrafts(now = new Date()) {
    await refreshSeoFlags();
    if (!seoReportFullEnabled()) return { enabled: false, created: 0, skipped: 0, reason: 'SEO_REPORT_FULL_ENABLED đang tắt.' };
    if (!isFirstThreeWeekdaysOfMonth(now)) return { enabled: true, created: 0, skipped: 0, reason: 'ngoài 3 ngày làm việc đầu tháng' };
    if (!(await this.repo.tablesReady())) return { enabled: true, created: 0, skipped: 0, reason: 'bảng GĐ4 chưa có' };
    const period = previousSeoReportPeriod(now);
    const customers = await this.repo.listSeoCustomers();
    let created = 0;
    let skipped = 0;
    for (const customerId of customers) {
      const outcome = await this.scheduleDraft(customerId, period, now);
      if (outcome === 'created') created += 1;
      else skipped += 1;
    }
    return { enabled: true, created, skipped, period, reason: null };
  }

  private async scheduleDraft(customerId: string, period: string, now: Date): Promise<'created' | 'skipped'> {
    if (await this.repo.hasAnyVersion(customerId, period)) return 'skipped';
    try {
      const customer = await this.assertCustomer(customerId, OPEN);
      const data = await this.buildSnapshot(customerId, customer.name, period, OPEN, now);
      const hash = fullSnapshotHash(data as unknown as Record<string, unknown>);
      const checks = reconcileReport(data, buildFullReportModel(data));
      return await this.repo.withPeriodLock(customerId, period, async (tx) => {
        if (await tx.hasAnyVersion(customerId, period)) return 'skipped' as const;
        await this.closeInLock(tx, customerId, period, data, hash, 'seo-report-cron', checks);
        return 'created' as const;
      });
    } catch (err) {
      if (err instanceof ConflictException || isUniqueViolation(err)) return 'skipped';
      throw err;
    }
  }

  async preview(customerId: string, periodRaw: string | undefined, scope: ClientScope, versionRaw?: string) {
    if (!seoReportFullEnabled()) return { enabled: false, reason: 'SEO_REPORT_FULL_ENABLED đang tắt.' };
    const period = this.resolvePeriod(periodRaw);
    const customer = await this.assertCustomer(customerId, scope);
    if (!(await this.repo.tablesReady())) return { enabled: true, schemaReady: false, reason: 'bảng GĐ4 chưa có', period };
    const versions = await this.repo.listVersions(customerId, period);
    const selected = versionRaw
      ? versions.find((row) => String(row.version) === String(versionRaw)) ?? null
      : versions[0] ?? null;
    const live = await this.buildSnapshot(customerId, customer.name, period, scope);
    const liveHash = fullSnapshotHash(live as unknown as Record<string, unknown>);
    const data = selected?.data ?? live;
    const model = buildFullReportModel(data);
    const reconciliation = selected ? await this.repo.listReconciliation(selected.id) : reconcileReport(live, model);
    return {
      enabled: true,
      schemaReady: true,
      period,
      versions: versions.map((row) => ({ id: row.id, version: row.version, status: row.status, createdAt: row.createdAt, createdBy: row.createdBy, dataHash: row.dataHash })),
      selected: selected ? { id: selected.id, version: selected.version, status: selected.status, dataHash: selected.dataHash } : null,
      dataChanged: selected ? selected.dataHash !== liveHash : false,
      model,
      reconciliation,
      chapters: model.chapters.map((chapter) => ({ id: chapter.id, title: chapter.title, status: chapter.status })),
    };
  }

  async submit(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope, actor: string) {
    const row = await this.requireVersion(customerId, periodRaw, version, scope);
    if (row.status !== 'draft') throw new ConflictException({ error: 'invalid_report_status', expected: 'draft' });
    const checks = await this.repo.listReconciliation(row.id);
    if (checks.length !== 16) throw new ConflictException({ error: 'reconciliation_incomplete' });
    if (hasBlockingFailure(checks.map((item) => ({ ruleCode: item.ruleCode, level: item.level, passed: item.passed, message: item.message, details: {} })))) {
      throw new ConflictException({ error: 'reconciliation_blocked', failures: checks.filter((item) => item.level === 'block' && !item.passed) });
    }
    return this.requireUpdated(await this.repo.updateStatus(row.id, { status: 'pending_approval', submitted_by: actor, submitted_at: new Date().toISOString() }, 'draft'), 'draft');
  }

  async approve(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope, actor: string, position: string | null) {
    assertReportApprover(position);
    const row = await this.requireVersion(customerId, periodRaw, version, scope);
    if (row.status !== 'pending_approval') throw new ConflictException({ error: 'invalid_report_status', expected: 'pending_approval' });
    const customer = await this.assertCustomer(customerId, scope);
    const live = await this.buildSnapshot(customerId, customer.name, row.period, scope);
    if (fullSnapshotHash(live as unknown as Record<string, unknown>) !== row.dataHash) {
      throw new ConflictException({ error: 'report_data_changed' });
    }
    const checks = await this.repo.listReconciliation(row.id);
    if (checks.length !== 16) throw new ConflictException({ error: 'reconciliation_incomplete' });
    if (checks.some((item) => item.level === 'block' && !item.passed)) throw new ConflictException({ error: 'reconciliation_blocked' });
    return this.requireUpdated(await this.repo.approveVersion({
      id: row.id,
      customerId,
      period: row.period,
      actor,
      approvedAt: new Date().toISOString(),
    }), 'pending_approval');
  }

  async reject(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope, actor: string, position: string | null, reason: string) {
    assertReportApprover(position);
    const row = await this.requireVersion(customerId, periodRaw, version, scope);
    if (row.status !== 'pending_approval') throw new ConflictException({ error: 'invalid_report_status', expected: 'pending_approval' });
    if (!reason.trim()) throw new BadRequestException({ error: 'reject_reason_required' });
    return this.requireUpdated(await this.repo.updateStatus(row.id, { status: 'rejected', rejected_by: actor, rejected_at: new Date().toISOString(), reject_reason: reason.trim() }, 'pending_approval'), 'pending_approval');
  }

  async withdraw(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope, actor: string, position: string | null, reason: string) {
    assertReportApprover(position);
    const row = await this.requireVersion(customerId, periodRaw, version, scope);
    if (row.status !== 'approved') throw new ConflictException({ error: 'invalid_report_status', expected: 'approved' });
    if (!reason.trim()) throw new BadRequestException({ error: 'withdraw_reason_required' });
    return this.requireUpdated(await this.repo.updateStatus(row.id, { status: 'superseded', withdrawn_by: actor, withdrawn_at: new Date().toISOString(), withdraw_reason: reason.trim() }, 'approved'), 'approved');
  }

  async exportPdf(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope, official: boolean) {
    const row = await this.requireVersion(customerId, periodRaw, version, scope);
    if (official) {
      if (row.status !== 'approved') throw new ConflictException({ error: 'official_pdf_requires_approval' });
      const customer = await this.assertCustomer(customerId, scope);
      const live = await this.buildSnapshot(customerId, customer.name, row.period, scope);
      const liveHash = fullSnapshotHash(live as unknown as Record<string, unknown>);
      if (liveHash !== row.dataHash) throw new ConflictException({ error: 'report_data_changed' });
      const checks = await this.repo.listReconciliation(row.id);
      if (checks.some((item) => item.level === 'block' && !item.passed)) throw new ConflictException({ error: 'reconciliation_blocked' });
    }
    const checks = await this.repo.listReconciliation(row.id);
    const rendered = await renderFullReportPdf(row.data, { official: official && row.status === 'approved', limits: checks });
    return { buffer: rendered.buffer, filename: `bao-cao-seo-geo_${row.period}_v${row.version}${official ? '' : '_nhap'}.pdf` };
  }

  private requireUpdated(row: SnapshotVersionRow | null, expected: string): SnapshotVersionRow {
    if (!row) throw new ConflictException({ error: 'invalid_report_status', expected });
    return row;
  }

  private async requireVersion(customerId: string, periodRaw: string | undefined, version: number, scope: ClientScope) {
    if (!seoReportFullEnabled()) throw new NotFoundException({ error: 'seo_report_full_disabled' });
    const period = this.resolvePeriod(periodRaw);
    await this.assertCustomer(customerId, scope);
    if (!(await this.repo.tablesReady())) throw new ConflictException({ error: 'seo_report_schema_missing' });
    const row = await this.repo.getVersion(customerId, period, version);
    if (!row) throw new NotFoundException({ error: 'report_version_not_found' });
    return row;
  }

  async listAcceptance(customerId: string, periodRaw: string | undefined, scope: ClientScope) {
    if (!seoReportFullEnabled()) return { enabled: false, reason: 'SEO_REPORT_FULL_ENABLED đang tắt.', rows: [] };
    const period = this.resolvePeriod(periodRaw);
    await this.assertCustomer(customerId, scope);
    if (!(await this.repo.tableReady('seo_content_acceptance_checks'))) {
      return { enabled: true, schemaReady: false, reason: 'bảng checklist chưa có', rows: [] };
    }
    return { enabled: true, schemaReady: true, rows: await this.repo.listAcceptance(customerId, period, false) };
  }

  async saveAcceptance(body: Record<string, unknown>, scope: ClientScope, actor: string) {
    const gate = await this.guardWrite();
    if (gate) return gate;
    const customerId = String(body.customer_id ?? '');
    const period = this.resolvePeriod(String(body.period ?? ''));
    await this.assertCustomer(customerId, scope);
    const url = String(body.url ?? '').trim();
    const checkItem = String(body.check_item ?? '').trim();
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException({ error: 'invalid_url' });
    if (!checkItem) throw new BadRequestException({ error: 'check_item_required' });
    if (typeof body.passed !== 'boolean') throw new BadRequestException({ error: 'passed_required' });
    const id = await this.repo.upsertAcceptance({
      customerId,
      period,
      url,
      checkItem,
      passed: body.passed,
      note: String(body.note ?? '').trim(),
      checkedBy: actor,
    });
    return { enabled: true, schemaReady: true, id };
  }

  async decideAcceptance(id: string, decision: 'approved' | 'rejected', scope: ClientScope, actor: string, position: string | null) {
    const gate = await this.guardWrite();
    if (gate) return gate;
    assertReportApprover(position);
    if (!(await this.repo.tableReady('seo_content_acceptance_checks'))) {
      return { enabled: true, schemaReady: false, reason: 'bảng checklist chưa có' };
    }
    const rows = await this.repo.listAcceptanceById(id);
    if (!rows) throw new NotFoundException({ error: 'acceptance_not_found' });
    await this.assertCustomer(rows.customerId, scope);
    if (rows.approvalStatus !== 'pending') throw new ConflictException({ error: 'invalid_acceptance_status' });
    await this.repo.decideAcceptance(id, decision, actor);
    return { enabled: true, id, approvalStatus: decision };
  }

  private async safe<T>(fn: () => Promise<T>): Promise<{ value: T | null; reason: string | null }> {
    try {
      return { value: await fn(), reason: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'lỗi nguồn';
      const flagOff = /disabled|tắt cờ|Not Found/i.test(message) || (err as { status?: number }).status === 404;
      return { value: null, reason: flagOff ? 'tắt cờ' : (message || 'lỗi nguồn') };
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

function reasonOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { reason?: unknown }).reason;
  return reason == null || reason === '' ? null : String(reason);
}

function narrativeTextOf(context: { narrativeValid: boolean; state: { kind: string; sections?: { summary_lines?: string[] } } } | null): string | null {
  if (!context || context.state.kind !== 'approved') return null;
  const lines = context.state.sections?.summary_lines ?? [];
  return lines.join('\n') || null;
}

export function assertReportApprover(position: string | null): void {
  assertAutomationApprover(position, 'ceo_or_mkl_required');
}

export { OPEN };
export type { SnapshotVersionRow };
