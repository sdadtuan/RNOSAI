import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PortalContentApprovalsPage from '@/app/meta/content-approvals/page';
import { decidePortalApproval, portalContentEnabled, rejectReasonReady } from './content-approvals';
import { buildPortalNavSections } from './nav';

vi.mock('@/components/PortalPageShell', () => ({
  PortalPageShell: ({ children }: { children: (ctx: { token: string }) => unknown }) => children({ token: 'portal' }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('portal content approvals', () => {
  it('cờ tắt thì ẩn nav và trang không gọi API', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    expect(portalContentEnabled()).toBe(false);
    const ids = buildPortalNavSections({ user: { role: 'approver' } as never }).map((section) => section.id);
    expect(ids).not.toContain('content-approvals');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const html = renderToStaticMarkup(createElement(PortalContentApprovalsPage));
    expect(html).toContain('portal-content-approvals-flag-off');
    expect(html).toContain('Tính năng đang tắt');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lý do bắt buộc và quyết định gửi fingerprint đang xem', async () => {
    expect(rejectReasonReady('')).toBe(false);
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await decidePortalApproval('portal', 'cycle-1', {
      decision: 'approved',
      cycle_id: 'cycle-1',
      fingerprint: 'fp-1',
    });
    const call = fetchMock.mock.calls[0];
    const body = JSON.parse(String((call[1] as { body: string }).body));
    expect(body.fingerprint).toBe('fp-1');
    expect(body.cycle_id).toBe('cycle-1');
    expect(String(call[0])).not.toContain('client_id');
  });
});
