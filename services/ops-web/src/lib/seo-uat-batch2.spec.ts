import { describe, expect, it } from 'vitest';
import { seoExportDateBounds, seoExportIncludesAlert } from './seo-uat-batch2';

describe('SEO UAT batch 2 ops-web', () => {
  it('S5-10 keeps the export window on ICT days through 23:59:59.999+07', () => {
    expect(seoExportDateBounds('2026-12-17', '2026-12-24')).toEqual({
      start: '2026-12-17T00:00:00+07:00',
      endExclusive: '2026-12-25T00:00:00+07:00',
    });
  });

  it('S5-10 keeps siteless WF09 alerts when exporting all projects of the customer', () => {
    const filter = { customerId: '42', seoProjectIds: ['7'] };
    expect(seoExportIncludesAlert({
      customerId: '42', siteId: 'site-1', seoProjectId: '7', projectId: 'p1', kind: 'alert', proposalType: 'alert',
    }, filter)).toBe(true);
    expect(seoExportIncludesAlert({
      customerId: '42', siteId: null, seoProjectId: null, projectId: 'p1', kind: 'alert', proposalType: 'alert',
    }, filter)).toBe(true);
    expect(seoExportIncludesAlert({
      customerId: '99', siteId: null, seoProjectId: null, projectId: 'p1', kind: 'alert', proposalType: 'alert',
    }, filter)).toBe(false);
  });
});
