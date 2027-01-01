import { reportIndexRate } from './seo-report-index-rate';

describe('report index rate', () => {
  it('divides indexed URLs by KPI 11 when every sitemap URL was inspected', () => {
    const result = reportIndexRate({ indexed: 80, inspected: 100, sitemapXmlCount: 100, kpi11: 120 });
    expect(result.complete).toBe(true);
    expect(result.rate).toBeCloseTo(80 / 120);
    expect(result.label).toBeNull();
    expect(result.display).toBe('66.7%');
  });

  it('divides by inspected URLs and labels partial inspection', () => {
    const result = reportIndexRate({ indexed: 40, inspected: 50, sitemapXmlCount: 100, kpi11: 120 });
    expect(result.complete).toBe(false);
    expect(result.rate).toBeCloseTo(0.8);
    expect(result.label).toBe('đã kiểm 50/100 URL sitemap');
    expect(result.display).toContain('đã kiểm 50/100 URL sitemap');
  });

  it('does not replace missing inspection with zero', () => {
    const result = reportIndexRate({ indexed: null, inspected: null, sitemapXmlCount: 100, kpi11: 120 });
    expect(result.rate).toBeNull();
    expect(result.display).toBe('Chưa có dữ liệu. Lý do: chưa có kết quả URL Inspection trong kỳ.');
  });
});
