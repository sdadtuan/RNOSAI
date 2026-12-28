import { describe, expect, it } from 'vitest';
import {
  describeSeoCron,
  fillGscCalendarDays,
  ga4MetricLabel,
  metricOrNa,
  normalizeRankPhrase,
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
