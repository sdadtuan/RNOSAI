import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { SeoHttp } from './seo-http';
import { SeoEnv } from './seo-providers';
import { DATAFORSEO_USD_PER_TASK } from './seo-pricing';
import { seoCompetitorEnabled } from './seo-report-flags';
import { isSeoReportPeriod } from './seo-report-inputs.flag';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { SeoCompetitorProfilesRepository } from './seo-competitor-profiles.repository';
import { domainRankLabel, fetchBacklinkSummary } from './seo-backlinks.provider';
import { BacklinkSnapshotRow, SeoBacklinksRepository } from './seo-backlinks.repository';
import { normalizeDomain } from './seo-competitor-profiles.service';

export type BudgetGate = (costUsd: number) => Promise<{
  allow: boolean;
  reason?: string;
  settle?: (costUsd: number) => Promise<void>;
  release?: () => Promise<void>;
}>;

export interface BacklinkScreen {
  customerId: string;
  period: string;
  flagOn: boolean;
  label: string;
  reason: string | null;
  sourceStatus: string | null;
  rows: BacklinkSnapshotRow[];
  manualInputs: Array<{ id: string; input_type: string; approval_status: string; entered_by: string; entered_at: string; file_name: string | null }>;
}

@Injectable()
export class SeoBacklinksService {
  constructor(
    private readonly repo: SeoBacklinksRepository,
    private readonly profiles: SeoCompetitorProfilesRepository,
    private readonly inputs: SeoReportInputsRepository,
    private readonly monthly: SeoMonthlyReportRepository,
  ) {}

  private assertEnabled(): void {
    if (!seoCompetitorEnabled()) {
      throw new NotFoundException({ error: 'seo_competitor_disabled', flag: 'SEO_COMPETITOR_ENABLED' });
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

  async readForCustomer(customerId: string, period: string, scope: ClientScope): Promise<BacklinkScreen> {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    return this.readStored(customerId, period);
  }

  async readBacklinksForReport(customerId: string, period: string, scope: ClientScope): Promise<BacklinkScreen> {
    return this.readForCustomer(customerId, period, scope);
  }

  async readStored(customerId: string, period: string): Promise<BacklinkScreen> {
    if (!isSeoReportPeriod(period)) {
      return empty(customerId, period, 'kỳ không hợp lệ');
    }
    if (!(await this.repo.tableReady())) return empty(customerId, period, 'bảng backlink chưa có');
    const status = (await this.inputs.listSourceStatus(customerId, period)).find((row) => row.source === 'dataforseo_backlinks');
    const manuals = await this.inputs.listManualInputs({ customerId, period });
    const csv = manuals.filter((row) => row.input_type === 'competitor_backlinks_csv' || row.input_type === 'ahrefs_backlinks_csv');
    const approvedManualIds = new Set(csv.filter((row) => row.approval_status === 'approved').map((row) => row.id));
    const approvedDomains = new Set(
      (await this.profiles.tableReady() ? await this.profiles.list(customerId) : [])
        .filter((row) => row.active && row.approval_status === 'approved')
        .map((row) => row.domain),
    );
    const rows = (await this.repo.list(customerId, period))
      .filter((row) => !row.manual_input_id || approvedManualIds.has(row.manual_input_id))
      .filter((row) => row.role !== 'competitor' || approvedDomains.has(row.domain))
      .map((row) => ({ ...row, rank_label: domainRankLabel(row.source) }));
    if (rows.length === 0) {
      const reason = status?.status === 'vượt ngân sách'
        ? 'vượt ngân sách'
        : status?.status === 'lỗi nguồn'
          ? (status.reason || 'lỗi nguồn')
          : 'chưa có snapshot backlink trong kỳ';
      return {
        customerId, period, flagOn: true, label: 'Chưa có dữ liệu', reason, sourceStatus: status?.status ?? null, rows: [],
        manualInputs: csv.map(publicManual),
      };
    }
    return {
      customerId, period, flagOn: true, label: 'backlink', reason: null, sourceStatus: status?.status ?? 'ok', rows,
      manualInputs: csv.map(publicManual),
    };
  }

  async runJob(input: {
    customerId: string;
    period: string;
    env: SeoEnv;
    http: SeoHttp;
    budget?: BudgetGate;
  }): Promise<{ status: string; reason: string; costUsd: number; written: number }> {
    if (!seoCompetitorEnabled()) return { status: 'tắt cờ', reason: 'SEO_COMPETITOR_ENABLED', costUsd: 0, written: 0 };
    if (!isSeoReportPeriod(input.period)) return { status: 'lỗi nguồn', reason: 'kỳ không hợp lệ', costUsd: 0, written: 0 };
    if (!(await this.repo.tableReady())) return { status: 'lỗi nguồn', reason: 'bảng backlink chưa có', costUsd: 0, written: 0 };
    const site = await this.profiles.siteForCustomer(input.customerId);
    if (!site) return { status: 'lỗi nguồn', reason: 'chưa có site', costUsd: 0, written: 0 };
    const approved = (await this.profiles.tableReady() ? await this.profiles.list(input.customerId) : [])
      .filter((row) => row.active && row.approval_status === 'approved');
    const targets = [
      { domain: normalizeDomain(site.domain) || site.domain, role: 'client' as const },
      ...approved.map((row) => ({ domain: row.domain, role: 'competitor' as const })),
    ];
    let costUsd = 0;
    let written = 0;
    for (const target of targets) {
      const gate = input.budget ? await input.budget(DATAFORSEO_USD_PER_TASK) : { allow: true };
      if (!gate.allow) {
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId,
          period: input.period,
          source: 'dataforseo_backlinks',
          status: 'vượt ngân sách',
          reason: gate.reason || 'vượt ngân sách',
        });
        return { status: 'vượt ngân sách', reason: 'vượt ngân sách', costUsd, written };
      }
      let fetched;
      try {
        fetched = await fetchBacklinkSummary({ domain: target.domain, env: input.env, http: input.http });
      } catch (err) {
        if (gate.release) await gate.release();
        const reason = err instanceof Error ? err.message : 'lỗi nguồn';
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId, period: input.period, source: 'dataforseo_backlinks', status: 'lỗi nguồn', reason,
        });
        return { status: 'lỗi nguồn', reason, costUsd, written };
      }
      const cost = fetched.summary.costUsd ?? DATAFORSEO_USD_PER_TASK;
      if (gate.settle) await gate.settle(cost);
      costUsd += cost;
      if (fetched.error || fetched.summary.missing) {
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId,
          period: input.period,
          source: 'dataforseo_backlinks',
          status: 'lỗi nguồn',
          reason: fetched.error || 'thiếu trường summary',
        });
        return { status: 'lỗi nguồn', reason: fetched.error || 'thiếu trường summary', costUsd, written };
      }
      await this.repo.upsert({
        customerId: input.customerId,
        siteId: site.siteId,
        period: input.period,
        domain: target.domain,
        role: target.role,
        backlinks: fetched.summary.backlinks,
        referringDomains: fetched.summary.referringDomains,
        referringDomainsDofollow: fetched.summary.referringDomainsDofollow,
        dofollowRatio: fetched.summary.dofollowRatio,
        domainRank: fetched.summary.domainRank,
        domainRankScale: fetched.summary.domainRankScale,
        source: 'dataforseo',
        manualInputId: null,
      });
      written += 1;
    }
    await this.inputs.upsertSourceStatus({
      customerId: input.customerId, period: input.period, source: 'dataforseo_backlinks', status: 'ok', reason: '',
    });
    return { status: 'ok', reason: '', costUsd, written };
  }

  async importCsv(body: { customer_id?: string; period?: string; input_type?: string; csv?: string; file_name?: string }, scope: ClientScope, actor: string) {
    this.assertEnabled();
    const customerId = String(body.customer_id ?? '');
    const period = String(body.period ?? '');
    const inputType = String(body.input_type ?? '');
    if (inputType !== 'competitor_backlinks_csv' && inputType !== 'ahrefs_backlinks_csv') {
      throw new BadRequestException({ error: 'invalid_input_type' });
    }
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    await this.assertCustomer(customerId, scope);
    const rows = parseCsv(String(body.csv ?? ''));
    if (!rows.length) throw new BadRequestException({ error: 'csv_empty' });
    return this.inputs.insertManualInput({
      customerId,
      period,
      inputType,
      valueJson: { rows },
      fileName: body.file_name ? String(body.file_name) : null,
      note: 'nhập tay',
      actor,
    });
  }

  async decideCsv(id: string, decision: 'approved' | 'rejected', scope: ClientScope, actor: string, position: string | null) {
    this.assertEnabled();
    assertAutomationApprover(position, 'ceo_or_mkl_required');
    const current = await this.inputs.getManualInput(id);
    if (!current) throw new NotFoundException({ error: 'manual_input_not_found' });
    if (current.input_type !== 'competitor_backlinks_csv' && current.input_type !== 'ahrefs_backlinks_csv') {
      throw new BadRequestException({ error: 'invalid_input_type' });
    }
    await this.assertCustomer(current.customer_id, scope);
    const decided = await this.inputs.decideManualInput(id, decision, actor);
    if (decision === 'approved' && decided) await this.applyApprovedCsv(decided);
    if (decision === 'rejected' && (await this.repo.tableReady())) await this.repo.deleteByManualInput(id);
    return decided;
  }

  private async applyApprovedCsv(row: { id: string; customer_id: string; period: string; input_type: string; value_json: unknown; approval_status: string }) {
    if (row.approval_status !== 'approved') return;
    if (!(await this.repo.tableReady())) return;
    const site = await this.profiles.siteForCustomer(row.customer_id);
    const source = row.input_type === 'ahrefs_backlinks_csv' ? 'ahrefs_csv' : 'manual_csv';
    const approvedDomains = new Set(
      (await this.profiles.list(row.customer_id)).filter((item) => item.approval_status === 'approved').map((item) => item.domain),
    );
    const clientDomain = site ? (normalizeDomain(site.domain) || site.domain) : '';
    for (const item of csvRows(row.value_json)) {
      const domain = normalizeDomain(item.domain);
      if (!domain) continue;
      const role = domain === clientDomain ? 'client' : 'competitor';
      if (role === 'competitor' && !approvedDomains.has(domain)) continue;
      await this.repo.upsert({
        customerId: row.customer_id,
        siteId: site?.siteId ?? null,
        period: row.period,
        domain,
        role,
        backlinks: item.backlinks,
        referringDomains: item.referringDomains,
        referringDomainsDofollow: item.referringDomainsDofollow,
        dofollowRatio: item.dofollowRatio,
        domainRank: item.domainRank,
        domainRankScale: source === 'ahrefs_csv' ? 'ahrefs' : (item.domainRankScale ?? 'manual'),
        source,
        manualInputId: row.id,
      });
    }
  }
}

function empty(customerId: string, period: string, reason: string): BacklinkScreen {
  return { customerId, period, flagOn: true, label: 'Chưa có dữ liệu', reason, sourceStatus: null, rows: [], manualInputs: [] };
}

function publicManual(row: { id: string; input_type: string; approval_status: string; entered_by: string; entered_at: Date | string; file_name: string | null }) {
  return {
    id: row.id,
    input_type: row.input_type,
    approval_status: row.approval_status,
    entered_by: row.entered_by,
    entered_at: String(row.entered_at),
    file_name: row.file_name,
  };
}

export function parseCsv(text: string): Array<Record<string, string>> {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((item) => item.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    headers.forEach((header, index) => { row[header] = (cells[index] ?? '').trim(); });
    return row;
  });
}

function csvRows(value: unknown): Array<{
  domain: string;
  backlinks: number | null;
  referringDomains: number | null;
  referringDomainsDofollow: number | null;
  dofollowRatio: number | null;
  domainRank: number | null;
  domainRankScale: string | null;
}> {
  const raw = value && typeof value === 'object' && Array.isArray((value as { rows?: unknown }).rows)
    ? (value as { rows: Array<Record<string, unknown>> }).rows
    : [];
  return raw.map((row) => ({
    domain: String(row.domain ?? ''),
    backlinks: nullableNumber(row.backlinks),
    referringDomains: nullableNumber(row.referring_domains),
    referringDomainsDofollow: nullableNumber(row.referring_domains_dofollow),
    dofollowRatio: nullableNumber(row.dofollow_ratio),
    domainRank: nullableNumber(row.domain_rank ?? row.dr),
    domainRankScale: row.domain_rank_scale ? String(row.domain_rank_scale) : null,
  }));
}

function nullableNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
