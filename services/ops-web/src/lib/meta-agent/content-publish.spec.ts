import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentPublishScreen, PublishJobDetails } from '@/components/meta-agent/ContentPublishScreen';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { canManagePublish, type PublishJob } from './content-publish';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => '/meta/agent/content-publish',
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

const job: PublishJob = {
  id: 'j1',
  client_id: 'c1',
  content_item_id: 'i1',
  variant_id: null,
  target_id: 't1',
  channel: 'fb_page',
  format: 'post',
  planned_at: '2026-12-28T04:00:00Z',
  mode: 'meta_scheduled',
  state: 'ON_HOLD',
  hold_reason: 'ai_disclosure_unverified',
  permalink: null,
  published_at: null,
  delay_seconds: 12,
  ai_disclosure_required: true,
  ai_disclosure_verified: false,
  ai_disclosure_method: null,
  attempt_count: 2,
  last_error_code: 'E_RATE_LIMIT',
  last_attempt: { id: 'a1', attempt_no: 1, step: 'fb_create_scheduled', request_method: 'POST', request_path: '/111/feed', outcome: 'ok', error_code: null },
  attempts: [{ id: 'a1', attempt_no: 1, step: 'fb_create_scheduled', request_method: 'POST', request_path: '/111/feed', outcome: 'ok', error_code: null }],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Content Agent E8 ops-web', () => {
  it('cờ trang tắt thì không có mục Lịch đăng và trang không gọi API', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(off).not.toContain('maa-content-publish');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const html = renderToStaticMarkup(createElement(ContentPublishScreen));
    expect(html).toContain('Tính năng đang tắt');
    expect(html).not.toContain('content-publish-screen');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cờ trang bật thì màn lịch đăng được dựng và không có Group/Threads', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(on).toContain('maa-content-publish');
    const html = renderToStaticMarkup(createElement(ContentPublishScreen));
    expect(html).toContain('Lịch đăng');
    expect(html).toContain('Facebook Page');
    expect(html).toContain('Instagram');
    expect(html).toContain('Từ ngày');
    expect(html).toContain('Đến ngày');
    expect(html).toContain('Target');
    expect(html).not.toContain('Threads');
    expect(html).not.toContain('TikTok');
    expect(html).not.toContain('YouTube');
    expect(html).not.toContain('Group');
  });

  it('hiện trạng thái, mode, độ lệch, khai báo AI, lý do ON_HOLD và khoá huỷ khi META_SCHEDULED', () => {
    const html = renderToStaticMarkup(createElement(PublishJobDetails, { job, manage: true }));
    expect(html).toContain('meta_scheduled');
    expect(html).toContain('ON_HOLD');
    expect(html).toContain('ai_disclosure_unverified');
    expect(html).toContain('12 giây');
    expect(html).toContain('chưa xác minh');
    expect(html).toContain('fb_create_scheduled');
    expect(html).toContain('Lần thử gần nhất');
    expect(html).toContain('Xác nhận đã khai báo AI');
    const scheduled = renderToStaticMarkup(createElement(PublishJobDetails, {
      job: { ...job, state: 'META_SCHEDULED', hold_reason: null },
      manage: true,
    }));
    expect(scheduled).toContain('disabled');
    expect(scheduled).toContain('E9');
    expect(scheduled).not.toContain('Gỡ bài');
    expect(scheduled).not.toContain('K6');
  });

  it('nút quản lý ẩn khi chưa có cap manage', () => {
    expect(canManagePublish(['content_publish:view'])).toBe(false);
    expect(canManagePublish(['content_publish:manage'])).toBe(true);
    const hidden = renderToStaticMarkup(createElement(PublishJobDetails, { job, manage: false }));
    expect(hidden).not.toContain('Huỷ');
    expect(hidden).not.toContain('Đưa vào hàng đợi');
  });
});
