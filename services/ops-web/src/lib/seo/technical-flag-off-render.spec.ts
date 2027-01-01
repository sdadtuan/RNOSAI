/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  router: { replace: () => undefined, push: () => undefined },
  params: new URLSearchParams('customer_id=1'),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: unknown }) => createElement('a', { href }, children as never),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => '/seo/technical',
  useSearchParams: () => nav.params,
}));
vi.mock('@/components/seo', () => ({
  SeoPageShell: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
}));
vi.mock('@/lib/api', () => ({
  staffMe: async () => ({ id: '1', email: 'a@b.c', display_name: 'A', position_id: 1, position_code: 'super-admin', caps: [] }),
  staffRefresh: async () => ({ access_token: 'tok' }),
  fetchSeoClients: async () => ({ clients: [{ customer_id: '1', customer_name: 'PTT', domains: ['ptt.test'] }] }),
  fetchSeoTechnicalIssues: async () => ({ issues: [], severity_matrix: { critical: 0, high: 0, medium: 0, low: 0 } }),
  fetchSeoCwv: async () => ({
    summary: {
      pass_rate_pct: 100, pass_count: 1, snapshot_count: 1, incomplete_count: 0, url_count: 1,
      device: 'mobile', source: 'pagespeed', avg_lcp_ms: 1200, avg_inp_ms: 80, avg_cls: 0.01,
      checked_at: '2026-12-01', formula: 'ok',
    },
    snapshots: [{ id: 1, url: 'https://ptt.test/', lcp_ms: 1200, inp_ms: 80, cls: 0.01, cwv_rating: 'pass', checked_at: '2026-12-01', device: 'desktop' }],
    desktop: { pass_rate_pct: 50 },
    https: { pages: 2, https_pages: 2 },
  }),
  fetchSeoCrawlSchedule: async () => ({ schedule: null }),
  captureSeoCwv: async () => ({ ok: true }),
  importSeoTechnicalCsv: async () => ({ ok: true }),
  patchSeoTechnicalIssue: async () => ({ ok: true }),
  upsertSeoCrawlSchedule: async () => ({ ok: true }),
}));

import SeoTechnicalPage from '@/app/seo/technical/page';

beforeEach(() => {
  localStorage.setItem('ptt_ops_access_token', 'tok');
  delete process.env.NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED;
  delete process.env.NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED;
});

afterEach(() => cleanup());

describe('MH03 flag off', () => {
  it('keeps the current CWV block, table headers, and hides desktop, field, and HTTPS', async () => {
    const view = render(createElement(SeoTechnicalPage));
    await waitFor(() => expect(view.getByText('Core Web Vitals')).toBeTruthy());
    const headings = [...view.container.querySelectorAll('h2')].map((node) => (node.textContent ?? '').trim());
    const tables = [...view.container.querySelectorAll('table')].map((table) => [...table.querySelectorAll('th')].map((node) => (node.textContent ?? '').trim()));
    expect(headings).toEqual(['Core Web Vitals', 'Crawl connector (Gate E2)']);
    expect(tables[0]).toEqual(['URL', 'LCP', 'INP', 'CLS', 'Rating', 'Checked']);
    expect(view.container.textContent).toContain('Thiết bị:');
    expect(view.container.textContent).not.toContain('Desktop');
    expect(view.container.textContent).not.toContain('HTTPS:');
    expect(view.container.textContent).not.toContain('LCP field');
  });
});
