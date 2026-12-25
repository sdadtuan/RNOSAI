import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChannelManageForms,
  ChannelTargetDetails,
  ContentChannelsScreen,
} from '@/components/meta-agent/ContentChannelsScreen';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { canManageChannels, missingPermissions, type ChannelTarget } from './content-channels';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => '/meta/agent/content-channels',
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

describe('Content Agent E7 ops-web', () => {
  it('cờ trang tắt thì không có mục Kết nối kênh và trang không gọi API', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(off).not.toContain('maa-content-channels');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const html = renderToStaticMarkup(createElement(ContentChannelsScreen));
    expect(html).toContain('Tính năng đang tắt');
    expect(html).not.toContain('content-channels-screen');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cờ trang bật thì màn kết nối kênh được dựng và không có Group/Threads', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((child) => child.id);
    expect(on).toContain('maa-content-channels');
    const html = renderToStaticMarkup(createElement(ContentChannelsScreen));
    expect(html).toContain('Kết nối kênh');
    expect(html).toContain('tài khoản chuyên nghiệp');
    expect(html).toContain('Unified Login');
    expect(html).toContain('Facebook Login for Business');
    expect(html).not.toContain('Threads');
    expect(html).not.toContain('TikTok');
    expect(html).not.toContain('YouTube');
    expect(html).not.toContain('Group');
  });

  it('nút quản lý ẩn khi chưa có cap manage và ô token không hiện lại giá trị', () => {
    expect(canManageChannels(['content_channel:view'])).toBe(false);
    expect(canManageChannels(['content_channel:manage'])).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const html = renderToStaticMarkup(createElement(ContentChannelsScreen));
    expect(html).not.toContain('Xác minh lại');
    expect(html).not.toContain('type="password"');
    const hidden = renderToStaticMarkup(createElement(ChannelManageForms, {
      manage: false,
      loginType: 'unified',
      configId: '',
      token: 'should-not-echo',
      channel: 'ig',
      connectionId: '',
      pageId: '',
      igUserId: '',
      connections: [],
      onLoginType: () => undefined,
      onConfigId: () => undefined,
      onToken: () => undefined,
      onChannel: () => undefined,
      onConnectionId: () => undefined,
      onPageId: () => undefined,
      onIgUserId: () => undefined,
      onRegister: () => undefined,
      onConnect: () => undefined,
    }));
    expect(hidden).toBe('');
    const shown = renderToStaticMarkup(createElement(ChannelManageForms, {
      manage: true,
      loginType: 'unified',
      configId: '',
      token: '',
      channel: 'ig',
      connectionId: '',
      pageId: '',
      igUserId: '',
      connections: [],
      onLoginType: () => undefined,
      onConfigId: () => undefined,
      onToken: () => undefined,
      onChannel: () => undefined,
      onConnectionId: () => undefined,
      onPageId: () => undefined,
      onIgUserId: () => undefined,
      onRegister: () => undefined,
      onConnect: () => undefined,
    }));
    expect(shown).toContain('type="password"');
    expect(shown).not.toContain('should-not-echo');
  });

  it('nêu quyền còn thiếu, loại tài khoản, login_type, PPA và AUD-33', () => {
    const target: ChannelTarget = {
      id: 't1',
      client_id: 'c1',
      connection_id: 'n1',
      channel: 'fb_page',
      page_id: '111',
      ig_user_id: null,
      display_name: 'Page thử',
      account_type: 'PAGE',
      login_type: 'fb_login_business',
      granted_permissions: ['pages_show_list'],
      page_tasks: [],
      ppa_status: 'unknown',
      has_page_token: true,
      status: 'connected',
      last_error_code: null,
      last_checked_at: '2026-12-25T00:00:00Z',
      aud33: { clean: false, findings: [{ code: 'AUD-33', reason: 'missing_permission', evidence: 'pages_manage_posts' }] },
    };
    expect(missingPermissions(target)).toContain('pages_manage_posts');
    const html = renderToStaticMarkup(createElement(ChannelTargetDetails, { row: target, manage: false }));
    expect(html).toContain('PAGE');
    expect(html).toContain('fb_login_business');
    expect(html).toContain('pages_show_list');
    expect(html).toContain('pages_manage_posts');
    expect(html).toContain('unknown');
    expect(html).toContain('AUD-33');
    expect(html).toContain('missing_permission');
    expect(html).not.toContain('Xác minh lại');
    const managed = renderToStaticMarkup(createElement(ChannelTargetDetails, { row: target, manage: true }));
    expect(managed).toContain('Xác minh lại');
  });
});
