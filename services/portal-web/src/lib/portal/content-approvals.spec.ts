import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalContentApprovalDetail } from '@/components/PortalContentApprovalDetail';
import PortalContentApprovalsPage from '@/app/meta/content-approvals/page';
import { decidePortalApproval, portalContentEnabled, rejectReasonReady } from './content-approvals';
import { setPortalRuntimeContent } from './feature-flags-runtime';
import { buildPortalNavSections } from './nav';

vi.mock('@/components/PortalPageShell', () => ({
  PortalPageShell: ({ children }: { children: (ctx: { token: string }) => unknown }) => children({ token: 'portal' }),
}));

afterEach(() => {
  setPortalRuntimeContent(null);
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

  it('giá trị NEXT_PUBLIC sai định dạng khóa tắt dù runtime API đang bật', () => {
    setPortalRuntimeContent(true);
    for (const raw of ['disabled', 'STOP', 'falsee', 'false']) {
      vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', raw);
      expect(portalContentEnabled()).toBe(false);
    }
  });

  it('biến chưa đặt hoặc chuỗi trắng vẫn lấy runtime API đang bật', () => {
    setPortalRuntimeContent(true);
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '');
    expect(portalContentEnabled()).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '   ');
    expect(portalContentEnabled()).toBe(true);
    vi.unstubAllEnvs();
    expect(portalContentEnabled()).toBe(true);
  });

  it('giá trị bật hợp lệ vẫn bật khi runtime API đang bật', () => {
    setPortalRuntimeContent(true);
    for (const raw of ['1', 'TRUE', 'yes', 'on']) {
      vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', raw);
      expect(portalContentEnabled()).toBe(true);
    }
  });

  it('khách thấy nội dung snapshot và nhãn khẩn', () => {
    const html = renderToStaticMarkup(createElement(PortalContentApprovalDetail, {
      detail: {
        id: 'c1',
        state: 'PENDING_CLIENT',
        fingerprint: 'fp',
        variant_id: null,
        caption: 'Caption khách',
        script: 'Lời thoại',
        hashtags: ['#mo'],
        cta: 'Đăng ký',
        channel: 'fb_page',
        planned_at: '2026-12-30',
        expedited: true,
        total_due_at: '2026-12-26',
        ai_disclosure_required: true,
        illustration_note: 'ảnh minh họa',
        assets: [{ id: 'a1', mime: 'image/jpeg' }],
      },
      previews: { a1: 'blob:portal' },
    }));
    expect(html).toContain('Caption khách');
    expect(html).toContain('Lời thoại');
    expect(html).toContain('#mo');
    expect(html).toContain('Đăng ký');
    expect(html).toContain('Duyệt khẩn');
    expect(html).toContain('ảnh minh họa');
    expect(html).toContain('blob:portal');
    expect(html).not.toContain('submitted_by');
  });
});
