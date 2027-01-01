import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { SeoContentAuditRepository } from './seo-content-audit.repository';
import { buildContentPeriodReport, ContentPeriodReport } from './seo-content-period';
import { parseMonth } from './seo-monthly-report.util';
import { seoContentAuditDetailEnabled } from './seo-report-flags';

@Injectable()
export class SeoContentAuditService {
  constructor(private readonly repo: SeoContentAuditRepository) {}

  /** Same numbers MH06, MH07, and the monthly report use. Reads CRM only. */
  async readForCustomer(customerId: string, period: string, pageType?: string): Promise<ContentPeriodReport> {
    if (!seoContentAuditDetailEnabled()) {
      return buildContentPeriodReport({ flagOn: false, period, plan: null, articles: null, audit: [], auditReason: null });
    }
    const month = parseMonth(period);
    if (!month) throw new BadRequestException({ error: 'invalid_period' });
    const [plan, articles, audit] = await Promise.all([
      this.safe(() => this.repo.plan(customerId, month.month)),
      this.repo.articles(customerId, month.month),
      this.repo.auditRows(customerId, month.month, pageType),
    ]);
    return buildContentPeriodReport({
      flagOn: true,
      period: month.month,
      plan: plan === 'missing' ? null : plan,
      articles,
      audit: audit ?? [],
      auditReason: audit == null || audit.length === 0
        ? 'Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.'
        : null,
    });
  }

  async savePlan(customerId: string, period: string, plannedCount: unknown, note: unknown, actor: string): Promise<ContentPeriodReport> {
    this.assertEnabled();
    const month = parseMonth(period);
    if (!month) throw new BadRequestException({ error: 'invalid_period' });
    const count = Number(plannedCount);
    if (!Number.isInteger(count) || count < 0) throw new BadRequestException({ error: 'invalid_planned_count' });
    await this.repo.savePlan(customerId, month.month, count, String(note ?? ''), actor);
    return this.readForCustomer(customerId, month.month);
  }

  async decidePlan(customerId: string, period: string, decision: 'approved' | 'rejected', actor: string, positionCode: string | null): Promise<ContentPeriodReport> {
    this.assertEnabled();
    assertAutomationApprover(positionCode, 'ceo_or_mkl_required');
    const month = parseMonth(period);
    if (!month) throw new BadRequestException({ error: 'invalid_period' });
    const row = await this.repo.decidePlan(customerId, month.month, decision, actor);
    if (!row) throw new NotFoundException({ error: 'content_plan_not_found' });
    return this.readForCustomer(customerId, month.month);
  }

  private assertEnabled(): void {
    if (!seoContentAuditDetailEnabled()) {
      throw new NotFoundException({ error: 'seo_content_audit_detail_disabled', flag: 'SEO_CONTENT_AUDIT_DETAIL_ENABLED' });
    }
  }

  private async safe<T>(read: () => Promise<T>): Promise<T | 'missing'> {
    try {
      return await read();
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      if (code === '42P01' || code === '42703') return 'missing';
      throw err;
    }
  }
}
