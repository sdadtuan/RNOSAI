/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  router: { replace: () => undefined, push: () => undefined },
  params: new URLSearchParams('customer_id=1&tab=audit'),
  route: { id: '9' },
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: unknown }) => createElement('a', { href }, children as never),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => '/seo/content',
  useSearchParams: () => nav.params,
  useParams: () => nav.route,
}));
vi.mock('@/components/seo', () => ({
  SeoPageShell: ({ title, children }: { title: string; children?: unknown }) => createElement('div', { 'data-shell': title }, children as never),
}));
vi.mock('@/components/layout', () => ({
  DetailPageLayout: ({ title, children }: { title: string; children?: unknown }) => createElement('div', null, createElement('h1', null, title), children as never),
}));
vi.mock('@/lib/api', () => ({
  staffMe: async () => ({ id: '1', email: 'a@b.c', display_name: 'A', position_id: 1, position_code: 'super-admin', caps: [] }),
  staffRefresh: async () => ({ access_token: 'tok' }),
  fetchSeoClients: async () => ({ clients: [{ customer_id: '1', customer_name: 'PTT', domains: ['ptt.test'] }] }),
  fetchSeoContentPipeline: async () => ({ board: { columns: [] } }),
  fetchSeoContentDetail: async () => ({ content: { id: 9, title: 'Bai mau', workflow_status: 'published', customer_id: 1, body_html: '', brief: {}, outline: {}, slug: 'bai-mau', publish_date: '2026-12-03' } }),
  fetchSeoAeoChecklist: async () => ({ checklist: { items: [] } }),
  fetchSeoContentVersions: async () => ({ versions: [] }),
  fetchSeoContentVersion: async () => ({ version: null }),
  fetchSeoContentVersionDiff: async () => ({ diff: '' }),
  approveSeoContent: async () => ({ ok: true }),
  patchSeoContent: async () => ({ ok: true }),
  restoreSeoContentVersion: async () => ({ ok: true }),
  saveSeoContentVersion: async () => ({ ok: true }),
  setSeoApprovalBackup: async () => ({ ok: true }),
  updateSeoContentStatus: async () => ({ ok: true }),
}));
vi.mock('@/lib/seo-agent-api', () => ({
  fetchContentAuditReport: async () => ({
    data: {
      flagOn: true,
      audit: [],
      auditReason: 'Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.',
    },
  }),
  fetchContentPeriodReport: async () => ({
    data: {
      flagOn: true,
      period: '2026-12',
      plannedCount: null,
      plannedReason: 'Chưa có dữ liệu. Lý do: kế hoạch chưa được CEO/MKL duyệt.',
      publishedCount: 1,
      indexedCount: null,
      indexedReason: 'Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.',
      articles: [{ id: 9, title: 'Bai mau', url: 'https://ptt.test/bai-mau', indexDisplay: 'Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.' }],
      plan: null,
    },
  }),
  saveContentPlan: async () => ({ data: null }),
  decideContentPlan: async () => ({ data: null }),
}));

import SeoContentPipelinePage from '@/app/seo/content/page';
import SeoContentDetailPage from '@/app/seo/content/[id]/page';

import { setSeoRuntimeFlags } from './runtime-flags';

beforeEach(() => {
  localStorage.setItem('ptt_ops_access_token', 'tok');
  setSeoRuntimeFlags({ SEO_CONTENT_AUDIT_DETAIL_ENABLED: { enabled: true } });
});

afterEach(() => {
  cleanup();
  setSeoRuntimeFlags(null);
});

describe('MH07 and MH06 when content audit is on', () => {
  it('shows the audit tab and the missing-data reason instead of zero', async () => {
    const view = render(createElement(SeoContentPipelinePage));
    await waitFor(() => expect(view.getByText('Audit nội dung')).toBeTruthy());
    await waitFor(() => expect(view.container.textContent).toContain('Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.'));
    expect(view.container.textContent).not.toContain('H2: 0');
  });

  it('shows Chưa có dữ liệu on a published article that has no index inspection', async () => {
    nav.params = new URLSearchParams('customer_id=1');
    const view = render(createElement(SeoContentDetailPage));
    await waitFor(() => expect(view.container.textContent).toContain('Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.'));
    expect(view.container.textContent).toContain('Trạng thái index');
  });
});
