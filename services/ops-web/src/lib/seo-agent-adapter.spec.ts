import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { adaptReport, reportProjectLabel } from './seo-agent-adapter';

describe('weekly report adapter', () => {
  it('does not treat a payload without scope as the new contract', () => {
    const report = adaptReport({
      id: '1',
      kpis: { pending: 1 },
      week: { iso: '2026-W50', from: '2026-12-07', to: '2026-12-13' },
    });
    expect(report.scope.projects).toEqual([]);
    expect(report.legacy_note).toContain('Biểu đồ');
    expect(reportProjectLabel(report)).toBe('');
  });

  it('renders the project line from a backend-shaped report', () => {
    const report = adaptReport({
      id: 'abc',
      title: 'Báo cáo tuần pttads.vn',
      status: 'pending_approval',
      item_id: 'item-1',
      week: { iso: '2026-W50', from: '2026-12-07', to: '2026-12-13' },
      scope: {
        customer: { id: '42', name: 'PTT' },
        projects: [{ id: '9', name: 'SEO', domain: 'pttads.vn' }],
      },
      kpis: { proposals: { approved: 1, total: 3 }, avg_position: { value: 4.2 } },
      pdf_url: null,
      alerts: [],
    });
    const html = renderToStaticMarkup(createElement('p', null, reportProjectLabel(report)));
    expect(html).toBe('<p>pttads.vn</p>');
    expect(report.item_id).toBe('item-1');
    expect(report.status).toBe('pending_approval');
    expect(report.kpis.clicks).toBeUndefined();
    expect(report.kpis.proposals).toEqual({ approved: 1, total: 3 });
  });
});
