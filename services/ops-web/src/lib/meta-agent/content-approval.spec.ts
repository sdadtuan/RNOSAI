import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentApprovalDetail } from '@/components/meta-agent/ContentApprovalDetail';
import { ContentApprovalScreen } from '@/components/meta-agent/ContentApprovalScreen';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canDecideApproval,
  canExportApproval,
  complianceRuleCodes,
  decideApproval,
  packageText,
  rejectReasonReady,
} from './content-approval';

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

  it('chi tiết hiện snapshot và ẩn nút khi thiếu cap', () => {
    const detail = {
      id: 'c1',
      client_id: 'k1',
      content_item_id: 'i1',
      variant_id: 'var-1',
      level: 'CA3',
      state: 'PENDING_INTERNAL',
      fingerprint: 'fp',
      stage_due_at: null,
      total_due_at: null,
      level_reasons: ['housing'],
      expedited: true,
      snapshot: {
        caption: 'Caption đã duyệt',
        script: 'Kịch bản',
        hashtags: ['#nha'],
        cta: 'Gọi ngay',
        channel: 'fb_page',
        format: 'post',
        planned_at: '2026-12-30T02:00:00Z',
        assets: [{ id: 'asset-1', mime: 'image/jpeg' }],
        ai_disclosure_required: true,
        illustration_note: 'ảnh minh họa',
      },
      compliance: { verdict: 'PASS', results: [{ code: 'FR-10.10', verdict: 'PASS' }] },
      history: [{ event_type: 'submitted', created_at: '2026-12-24T02:00:00Z' }],
    };
    const html = renderToStaticMarkup(createElement(ContentApprovalDetail, {
      detail,
      caps: ['content:approve_ca3'],
      pack: { caption: 'Caption đã duyệt', hashtags: ['#nha'], cta: 'Gọi ngay', script: 'Kịch bản', ai_disclosure: 'Bật nhãn AI content khi đăng' },
      previews: { 'asset-1': 'blob:preview' },
    }));
    expect(html).toContain('Caption đã duyệt');
    expect(html).toContain('Kịch bản');
    expect(html).toContain('#nha');
    expect(html).toContain('Gọi ngay');
    expect(html).toContain('PASS');
    expect(html).toContain('FR-10.10:PASS');
    expect(html).toContain('Biến thể var-1');
    expect(html).toContain('submitted');
    expect(complianceRuleCodes([{ code: 'FR-10.10', verdict: 'PASS' }])).toEqual(['FR-10.10:PASS']);
    expect(html).toContain('blob:preview');
    expect(html).not.toContain('Duyệt CA3');
    expect(html).not.toContain('Giờ làm việc');
    expect(html).not.toContain('storage_ref');
    const ops = renderToStaticMarkup(createElement(ContentApprovalDetail, {
      detail,
      caps: ['content_calendar_hours:manage', 'content_delegation:manage', 'content:crisis_mode', 'content:expedite_ca3'],
      pack: { caption: 'Caption đã duyệt' },
    }));
    expect(ops).not.toContain('Giờ làm việc');
    expect(ops).not.toContain('Uỷ quyền');
    expect(ops).not.toContain('Khủng hoảng');
    expect(ops).not.toContain('Xác nhận khẩn');
    expect(ops).not.toContain('Sao chép gói');
    expect(ops).toContain('Tải .txt');
    expect(packageText({
      caption: 'A',
      hashtags: ['#x'],
      cta: 'C',
      script: 'S',
      planned_at: '2026-12-30',
      assets: [{ id: 'asset-1', download: '/api/v1/meta-agent/content-approvals/c1/assets/asset-1' }],
      ai_disclosure: 'AI',
      illustration_note: 'ảnh minh họa',
    })).toContain('ảnh minh họa');
  });

  it('nút Duyệt Từ chối Xuất bài theo cap thật từ GET /me', () => {
    expect(canDecideApproval([])).toBe(false);
    expect(canDecideApproval(['content_calendar:manage'])).toBe(false);
    expect(canDecideApproval(['content:approve_ca1'])).toBe(true);
    expect(canDecideApproval(['content:approve_ca2_editor'])).toBe(true);
    expect(canDecideApproval(['content:approve_ca2_am'])).toBe(true);
    expect(canDecideApproval(['content:approve_ca3'])).toBe(true);
    expect(canExportApproval([])).toBe(false);
    expect(canExportApproval(['content:approve_ca3'])).toBe(false);
    expect(canExportApproval(['content_calendar:manage'])).toBe(true);
    const screen = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../components/meta-agent/ContentApprovalScreen.tsx'),
      'utf8',
    );
    expect(screen).toContain('canDecideApproval(caps)');
    expect(screen).toContain('canExportApproval(caps)');
  });
});
