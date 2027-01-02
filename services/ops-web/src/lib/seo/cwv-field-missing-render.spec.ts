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
      device: 'mobile', source: 'pagespeed', avg_lcp_ms: 1800, avg_inp_ms: 90, avg_cls: 0.02,
      avg_field_lcp_ms: null, avg_field_inp_ms: null, avg_field_cls: null,
      checked_at: '2026-12-01', formula: 'ok',
    },
    snapshots: [{
      id: 1, url: 'https://ptt.test/', lcp_ms: 1800, inp_ms: 90, cls: 0.02, cwv_rating: 'pass',
      checked_at: '2026-12-01', device: 'mobile', field_available: false, field_lcp_ms: null,
    }],
    desktop: { pass_rate_pct: null, avg_lcp_ms: null },
    https: { pages: null, https_pages: null, reason: 'chưa crawl WF01' },
  }),
  fetchSeoCrawlSchedule: async () => ({ schedule: null }),
  captureSeoCwv: async () => ({ ok: true }),
  importSeoTechnicalCsv: async () => ({ ok: true }),
  patchSeoTechnicalIssue: async () => ({ ok: true }),
  upsertSeoCrawlSchedule: async () => ({ ok: true }),
}));

import SeoTechnicalPage from '@/app/seo/technical/page';

const REASON = 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập';

import { setSeoRuntimeFlags } from './runtime-flags';

beforeEach(() => {
  localStorage.setItem('ptt_ops_access_token', 'tok');
  setSeoRuntimeFlags({ SEO_PSI_DESKTOP_ENABLED: { enabled: true } });
  delete process.env.NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED;
});

afterEach(() => {
  cleanup();
  setSeoRuntimeFlags(null);
});

describe('MH03 missing CrUX', () => {
  it('shows the field reason and does not put the lab LCP in the field cell', async () => {
    const view = render(createElement(SeoTechnicalPage));
    await waitFor(() => expect(view.getByText('Core Web Vitals')).toBeTruthy());
    expect(view.container.textContent).toContain(REASON);
    const fieldHeader = [...view.container.querySelectorAll('th')].find((node) => node.textContent === 'LCP field');
    expect(fieldHeader).toBeTruthy();
    const row = view.container.querySelector('tbody tr');
    const cells = [...(row?.querySelectorAll('td') ?? [])].map((node) => node.textContent ?? '');
    expect(cells).toContain('1800');
    expect(cells).toContain(REASON);
    expect(cells.filter((cell) => cell === '1800')).toHaveLength(1);
  });
});
