import { describe, expect, it } from 'vitest';
import {
  competitorsFormText,
  describeSeoCron,
  fillGscCalendarDays,
  ga4MetricLabel,
  metricOrNa,
  normalizeRankPhrase,
  pickExistingOnboardingSite,
  sameAsProfileError,
  seoBodyChecklist,
  seoWorkflowTriggerLabel,
} from './seo-uat-consolidated';

describe('SEO UAT consolidated UI helpers', () => {
  it('S5-07 shows WF02 daily 06:00 ICT and draft schedule state', () => {
    expect(describeSeoCron('0 6 * * *')).toBe('Hằng ngày 06:00 ICT');
    expect(seoWorkflowTriggerLabel({
      trigger_type: 'schedule',
      status: 'draft',
      definition_json: { seo_agent: true, cron: '0 6 * * *' },
    })).toContain('Hằng ngày 06:00 ICT');
    expect(seoWorkflowTriggerLabel({
      trigger_type: 'manual',
      status: 'draft',
      definition_json: { seo_agent: true },
    })).toContain('Thủ công');
  });

  it('UAT-14 fills 28 calendar days and marks missing dates', () => {
    const rows = fillGscCalendarDays([{ stat_date: '2026-12-27', clicks: 4, impressions: 23 }], 28, new Date('2026-12-28T00:00:00Z'));
    expect(rows).toHaveLength(28);
    expect(rows.some((row) => row.missing)).toBe(true);
    expect(rows.find((row) => row.stat_date === '2026-12-27')?.clicks).toBe(4);
  });

  it('UAT-14 uses the ICT calendar day before 07:00 sáng', () => {
    const rows = fillGscCalendarDays([], 2, new Date('2026-12-27T18:30:00.000Z'));
    expect(rows.map((row) => row.stat_date)).toEqual(['2026-12-27', '2026-12-28']);
  });

  it('UAT-18 loads competitors and picks the matching site only', () => {
    expect(competitorsFormText([{ domain: 'rival.example.test' }, { name: 'Khách mẫu đối thủ' }])).toBe('rival.example.test\nKhách mẫu đối thủ');
    const sites = [
      { id: 'site-a', customer_id: '9', seo_project_id: '11', domain: 'a.example.test' },
      { id: 'site-b', customer_id: '9', seo_project_id: '22', domain: 'b.example.test' },
    ];
    expect(pickExistingOnboardingSite(sites, { customerId: '9', projectId: '22' })?.id).toBe('site-b');
    expect(pickExistingOnboardingSite(sites, { customerId: '9', siteId: 'site-a' })?.id).toBe('site-a');
    expect(pickExistingOnboardingSite(sites, { customerId: '9', projectId: '99' })).toBeNull();
    expect(pickExistingOnboardingSite(sites, { customerId: '9' })).toBeNull();
  });

  it('UAT-08 and UAT-15 show N/A instead of blank or fake zero', () => {
    expect(metricOrNa(null)).toBe('N/A – chưa có dữ liệu');
    expect(ga4MetricLabel(false, 0)).toBe('Chưa đồng bộ');
    expect(ga4MetricLabel(true, 0)).toBe('0');
  });

  it('S5-01 and UAT-27 validate profile URLs and normalize phrases', () => {
    expect(sameAsProfileError('https://zalo.me/')).toBeTruthy();
    expect(sameAsProfileError('https://example.test/khach-mau')).toBeNull();
    expect(normalizeRankPhrase('seo agency.')).toBe('seo agency');
  });

  it('UAT-24 builds a basic SEO checklist from markdown', () => {
    const checks = seoBodyChecklist({
      title: 'Khach mau thiet ke website',
      body: '# Khach mau\n\n## Dich vu\n\nthiet ke website\n\n[Noi bo](/seo)',
      keyword: 'thiet ke website',
      meta: 'Mo ta',
    });
    expect(checks.every((row) => !row.startsWith('Thiếu'))).toBe(true);
  });
});
