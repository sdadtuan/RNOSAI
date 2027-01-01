/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const nav = vi.hoisted(() => ({
  router: { replace: () => undefined, push: () => undefined },
  params: new URLSearchParams('customer_id=1'),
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
  staffMe: async () => {
    calls.push('staffMe');
    return { id: '1', email: 'a@b.c', display_name: 'A', position_id: 1, position_code: 'super-admin', caps: [] };
  },
  staffRefresh: async () => ({ access_token: 'tok' }),
  fetchSeoClients: async () => {
    calls.push('fetchSeoClients');
    return { clients: [{ customer_id: '1', customer_name: 'PTT', domains: ['ptt.test'] }] };
  },
  fetchSeoContentPipeline: async () => {
    calls.push('fetchSeoContentPipeline');
    return { board: { columns: [{ key: 'idea', label: 'Idea', items: [{ id: 9, title: 'Bai mau', workflow_status: 'idea', due_date: null }] }] } };
  },
  fetchSeoContentDetail: async () => {
    calls.push('fetchSeoContentDetail');
    return { content: { id: 9, title: 'Bai mau', workflow_status: 'published', customer_id: 1, body_html: '', brief: {}, outline: {}, slug: 'bai-mau' } };
  },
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
  fetchContentAuditReport: async () => {
    calls.push('fetchContentAuditReport');
    return { data: null };
  },
  fetchContentPeriodReport: async () => {
    calls.push('fetchContentPeriodReport');
    return { data: null };
  },
}));

import SeoContentPipelinePage from '@/app/seo/content/page';
import SeoContentDetailPage from '@/app/seo/content/[id]/page';

beforeEach(() => {
  calls.length = 0;
  localStorage.setItem('ptt_ops_access_token', 'tok');
  delete process.env.NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED;
});

afterEach(() => cleanup());

describe('MH06 and MH07 flag off', () => {
  it('keeps the content pipeline and does not show the audit tab or call the new APIs', async () => {
    const view = render(createElement(SeoContentPipelinePage));
    await waitFor(() => expect(view.getByText('Bai mau')).toBeTruthy());
    expect(view.container.textContent).toContain('Toàn bộ pipeline');
    expect(view.container.textContent).toContain('Lọc dự án');
    expect(view.container.textContent).not.toContain('Audit nội dung');
    expect(view.container.textContent).not.toContain('Kế hoạch số bài');
    expect(calls).toContain('fetchSeoContentPipeline');
    expect(calls).not.toContain('fetchContentAuditReport');
    expect(calls).not.toContain('fetchContentPeriodReport');
  });

  it('keeps the content detail page without the index-status block', async () => {
    const view = render(createElement(SeoContentDetailPage));
    await waitFor(() => expect(view.getByText('Bai mau')).toBeTruthy());
    expect(view.container.textContent).not.toContain('Trạng thái index');
    expect(calls).toContain('fetchSeoContentDetail');
    expect(calls).not.toContain('fetchContentPeriodReport');
  });
});
