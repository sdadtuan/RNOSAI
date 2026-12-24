import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentApprovalScreen } from '@/components/meta-agent/ContentApprovalScreen';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { decideApproval, rejectReasonReady } from './content-approval';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => '/meta/agent/content-approvals',
}));

vi.mock('@/components/meta-agent/MetaAgentPageShell', () => ({
  MetaAgentPageShell: ({
    children,
    featureEnabled,
    title,
  }: {
    children: unknown;
    featureEnabled?: boolean;
    title: string;
  }) => (featureEnabled === false
    ? createElement('p', null, 'Tính năng đang tắt')
    : createElement('div', null, title, children as never)),
}));

vi.mock('@/lib/auth', () => ({
  getAccessToken: () => 'token',
  getStoredUser: () => ({ id: 1, email: 'a@b.c', caps: [{ section: 'crm_facebook_ads', action: 'view' }] }),
  clearSession: () => undefined,
  hasCap: (user: { caps?: { section: string; action: string }[] } | null, section: string, action = 'view') =>
    Boolean(user?.caps?.some((cap) => cap.section === section && cap.action === action)),
}));

const user = { id: 1, email: 'a@b.c', caps: [{ section: 'crm_facebook_ads', action: 'view' }] } as never;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Content Agent E6 ops-web', () => {
  it('cờ trang tắt thì không có mục Duyệt nội dung và trang không gọi API', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(off).not.toContain('maa-content-approvals');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const html = renderToStaticMarkup(createElement(ContentApprovalScreen));
    expect(html).toContain('Tính năng đang tắt');
    expect(html).not.toContain('content-approval-screen');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cờ trang bật thì màn duyệt được dựng', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(on).toContain('maa-content-approvals');
    const html = renderToStaticMarkup(createElement(ContentApprovalScreen));
    expect(html).toContain('Duyệt nội dung');
  });

  it('lý do từ chối bắt buộc và quyết định gửi cycle cùng fingerprint', async () => {
    expect(rejectReasonReady('   ')).toBe(false);
    expect(rejectReasonReady('sai giá')).toBe(true);
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await decideApproval('token', 'cycle-1', {
      client_id: 'client-1',
      decision: 'rejected',
      cycle_id: 'cycle-1',
      fingerprint: 'abc',
      variant_id: 'variant-1',
      reason: 'sai giá',
    });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(body.variant_id).toBe('variant-1');
    expect(body.fingerprint).toBe('abc');
    expect(body.cycle_id).toBe('cycle-1');
  });
});
