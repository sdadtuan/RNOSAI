/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const nav = vi.hoisted(() => ({
  router: { replace: () => undefined, push: () => undefined },
  params: new URLSearchParams('customer_id=1'),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: unknown }) =>
    createElement('a', { href }, children as never),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => '/seo/reports',
  useSearchParams: () => nav.params,
}));

vi.mock('@/components/seo', () => ({
  SeoPageShell: ({ title, children }: { title: string; children?: unknown }) =>
    createElement('div', { 'data-shell': title }, children as never),
}));

vi.mock('@/lib/seo/charts', () => ({
  SeoGscTrendChart: () => createElement('div', { 'data-chart': 'gsc' }),
}));

vi.mock('@/lib/api', () => ({
  staffMe: async () => {
    calls.push('staffMe');
    return { id: '1', email: 'a@b.c', display_name: 'A', position_id: 1, position_code: 'super-admin', caps: [] };
  },
  staffRefresh: async () => {
    calls.push('staffRefresh');
    return { access_token: 'tok' };
  },
  fetchSeoClients: async () => {
    calls.push('fetchSeoClients');
    return { clients: [{ customer_id: '1', customer_name: 'PTT', domains: ['ptt.test'] }] };
  },
  fetchSeoDashboard: async () => {
    calls.push('fetchSeoDashboard');
    return {
      dashboard: {
        days: 28,
        gsc: { clicks: 12, impressions: 40, avg_ctr: 0.3 },
        avg_position: 4.2,
        top_queries: [{ query: 'spa', clicks: 3, impressions: 40, position: 4 }],
        top_pages: [{ page: 'https://ptt.test/', clicks: 3, impressions: 40 }],
        previous_gsc: { clicks: 2, impressions: 30 },
        content_chart: [],
        severity_chart: [],
      },
    };
  },
  fetchSeoReportSchedules: async () => {
    calls.push('fetchSeoReportSchedules');
    return {
      schedules: [{
        id: 's1',
        dashboard_type: 'seo',
        cadence: 'weekly',
        recipient_emails: ['a@b.c'],
        active: true,
        next_run_at: null,
        last_run_at: null,
      }],
    };
  },
  fetchSeoAlerts: async () => {
    calls.push('fetchSeoAlerts');
    return { alerts: [] };
  },
  fetchSeoAttribution: async () => {
    calls.push('fetchSeoAttribution');
    return {
      summary: { synced: true, sessions: 10, users: 8, conversions: 1, revenue: 100, conversion_rate: 0.1, revenue_per_session: 10 },
      top_landing_pages: [{ landing_page: 'https://ptt.test/', sessions: 10, conversions: 1, revenue: 100 }],
    };
  },
  downloadSeoReportExport: async () => {
    calls.push('downloadSeoReportExport');
    return { blob: new Blob(), filename: 'x.csv' };
  },
  fetchSeoBiStatus: async () => {
    calls.push('fetchSeoBiStatus');
    return { clickhouse_configured: false, bi_export_enabled: false, cwv_stub: false, serp_provider: 'stub' };
  },
  fetchSeoBiDashboard: async () => {
    calls.push('fetchSeoBiDashboard');
    const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
    return { totals: { clicks: 4, impressions: 20 }, gsc_series: [{ stat_date: today, clicks: 4, impressions: 20 }] };
  },
  fetchSeoBiParity: async () => {
    calls.push('fetchSeoBiParity');
    return { metrics: ['clicks'], totals_by_metric: { clicks: 4 } };
  },
  exportSeoClickhouse: async () => {
    calls.push('exportSeoClickhouse');
    return { ok: true, mode: 'queued' };
  },
  fetchGa4Report: async () => {
    calls.push('fetchGa4Report');
    return { ok: true };
  },
}));

import SeoReportsPage from '@/app/seo/reports/page';
import SeoBiPage from '@/app/seo/bi/page';

const snapshot = JSON.parse(
  readFileSync(resolve(__dirname, 'report-flag-off-pre-c.snapshot.json'), 'utf8'),
) as {
  reports: PageShot;
  bi: PageShot;
};

type PageShot = {
  headings: string[];
  kpiLabels: string[];
  tables: Array<{ headers: string[]; rows: number }>;
  api: string[];
};

function shot(root: HTMLElement, api: string[]): PageShot {
  return {
    headings: [...root.querySelectorAll('h1,h2,h3')].map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim()),
    kpiLabels: [...root.querySelectorAll('.summary-card .muted')].map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim()),
    tables: [...root.querySelectorAll('table')].map((table) => ({
      headers: [...table.querySelectorAll('th')].map((node) => (node.textContent ?? '').trim()),
      rows: table.querySelectorAll('tbody tr').length,
    })),
    api: [...new Set(api)].sort(),
  };
}

beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  localStorage.setItem('ptt_ops_access_token', 'tok');
  for (const key of [
    'NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED',
    'NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED',
    'NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED',
  ]) delete process.env[key];
});

afterEach(() => {
  cleanup();
});

describe('flag-off render of reports and BI matches the pre-GĐ1-C structure', () => {
  it('renders /seo/reports blocks, titles, tables, and API calls from before GĐ1-C', async () => {
    const view = render(createElement(SeoReportsPage));
    await waitFor(() => {
      expect(view.getByText('Organic attribution (28 ngày) · nguồn GA4')).toBeTruthy();
    });
    expect(view.queryByText(/GA4 theo kênh/)).toBeNull();
    expect(calls).not.toContain('fetchGa4Report');
    expect(shot(view.container, calls)).toEqual(snapshot.reports);
  });

  it('renders /seo/bi blocks, titles, tables, and API calls from before GĐ1-C', async () => {
    const view = render(createElement(SeoBiPage));
    await waitFor(() => {
      expect(view.getByText(/Organic attribution/)).toBeTruthy();
    });
    expect(view.queryByText(/Xem GA4 theo kênh/)).toBeNull();
    expect(calls).not.toContain('fetchGa4Report');
    expect(shot(view.container, calls)).toEqual(snapshot.bi);
  });
});
