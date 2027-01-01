import { buildContentPeriodReport } from './seo-content-period';
import { SeoContentAuditService } from './seo-content-audit.service';

describe('GĐ1-E period plan and screen = report', () => {
  it('keeps an unapproved plan out of the customer-facing number', () => {
    const report = buildContentPeriodReport({
      flagOn: true,
      period: '2026-12',
      plan: {
        plannedCount: 4,
        approvalStatus: 'pending',
        enteredBy: 'seo@ptt',
        enteredAt: '2026-12-01T02:00:00.000Z',
        updatedBy: 'seo@ptt',
        updatedAt: '2026-12-01T02:00:00.000Z',
        approvedBy: null,
        approvedAt: null,
      },
      articles: [],
    });
    expect(report.plannedCount).toBeNull();
    expect(report.plannedReason).toBe('Chưa có dữ liệu. Lý do: kế hoạch chưa được CEO/MKL duyệt.');
    expect(report.plan?.plannedCount).toBe(4);
    expect(report.plan?.enteredBy).toBe('seo@ptt');
    expect(report.manualLabel).toBe('nhập tay');
  });

  it('uses the approved plan and does not turn a missing published count into 0', () => {
    const missing = buildContentPeriodReport({ flagOn: true, period: '2026-12', plan: null, articles: null });
    expect(missing.plannedCount).toBeNull();
    expect(missing.publishedCount).toBeNull();
    expect(missing.indexedCount).toBeNull();
    expect(missing.publishedReason).toContain('Chưa có dữ liệu');

    const ready = buildContentPeriodReport({
      flagOn: true,
      period: '2026-12',
      plan: {
        plannedCount: 2,
        approvalStatus: 'approved',
        enteredBy: 'seo@ptt',
        enteredAt: '2026-12-01T02:00:00.000Z',
        updatedBy: 'mkl',
        updatedAt: '2026-12-02T02:00:00.000Z',
        approvedBy: 'mkl',
        approvedAt: '2026-12-02T02:00:00.000Z',
      },
      articles: [
        { id: 1, title: 'A', url: 'https://example.test/a', published: true, indexed: true, indexDisplay: 'Đã index' },
        { id: 2, title: 'B', url: 'https://example.test/b', published: true, indexed: null, indexDisplay: 'Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.' },
      ],
    });
    expect(ready.plannedCount).toBe(2);
    expect(ready.publishedCount).toBe(2);
    expect(ready.indexedCount).toBe(1);
    expect(ready.articlesWithoutIndexData).toBe(1);
  });

  it('returns the same period numbers for the screen reader and the monthly report reader while fetch is blocked', async () => {
    const previous = process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = '1';
    const blocked = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const repo = {
        plan: async () => ({
          plannedCount: 2,
          approvalStatus: 'approved',
          enteredBy: 'seo@ptt',
          enteredAt: '2026-12-01T02:00:00.000Z',
          updatedBy: 'seo@ptt',
          updatedAt: '2026-12-01T02:00:00.000Z',
          approvedBy: 'ceo',
          approvedAt: '2026-12-02T02:00:00.000Z',
        }),
        articles: async () => ([
          { id: 1, title: 'A', url: 'https://example.test/a', published: true, indexed: true, indexDisplay: 'Đã index' },
        ]),
        auditRows: async () => ([{ url: 'https://example.test/a', h2Count: 2, qualityScore: 80 }]),
      };
      const service = new SeoContentAuditService(repo as never);
      const screen = await service.readForCustomer('5', '2026-12');
      const report = await service.readForCustomer('5', '2026-12');
      expect(screen.plannedCount).toBe(report.plannedCount);
      expect(screen.publishedCount).toBe(report.publishedCount);
      expect(screen.indexedCount).toBe(report.indexedCount);
      expect(screen.audit[0]?.h2Count).toBe(report.audit[0]?.h2Count);
      expect(screen.plannedCount).toBe(2);
    } finally {
      globalThis.fetch = blocked;
      if (previous === undefined) delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
      else process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = previous;
    }
  });

  it('rejects approval from a position that is not CEO or MKL', async () => {
    const previous = process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
    process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = '1';
    try {
      const repo = { decidePlan: async () => ({ approvalStatus: 'approved' }) };
      const service = new SeoContentAuditService(repo as never);
      await expect(service.decidePlan('5', '2026-12', 'approved', 'am@ptt', 'acm')).rejects.toThrow(/ceo_or_mkl_required|Forbidden|CEO/i);
    } finally {
      if (previous === undefined) delete process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED;
      else process.env.SEO_CONTENT_AUDIT_DETAIL_ENABLED = previous;
    }
  });
});
