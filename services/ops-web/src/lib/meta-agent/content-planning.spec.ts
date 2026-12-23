import { readFileSync } from 'fs';
import { resolve } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { wallTimeToIso } from '@/components/meta-agent/ContentPlanningScreens';
import {
  CONTENT_CHANNELS,
  approveCalendar,
  listPillars,
  localTime,
  parseTimes,
  planningErrorText,
  proposeCalendar,
  weightSum,
} from './content-planning';

const user = { id: 1, email: 'a@b.c', caps: [{ section: 'crm_facebook_ads', action: 'view' }] } as never;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Content Agent E2: menu và cờ trang', () => {
  it('cờ trang Content tắt thì không có mục Content pillar / Lịch nội dung; bật thì có', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(off).not.toContain('maa-content-pillars');
    expect(off).not.toContain('maa-content-calendar');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(on).toContain('maa-content-pillars');
    expect(on).toContain('maa-content-calendar');
  });

  it('hai trang nằm sau khung trang Meta Agent với cờ Content', () => {
    const source = readFileSync(resolve(__dirname, '../../components/meta-agent/ContentPlanningScreens.tsx'), 'utf8');
    expect(source.match(/featureEnabled=\{metaAgentContentEnabled\(\)\}/g)).toHaveLength(2);
    for (const page of ['content-pillars', 'content-calendar']) {
      expect(readFileSync(resolve(__dirname, `../../app/meta/agent/${page}/page.tsx`), 'utf8')).toContain('ContentPlanningScreens');
    }
  });
});

describe('Content Agent E2: kênh, giờ và tỷ trọng', () => {
  it('bộ chọn kênh chỉ có Facebook Page và Instagram, và màn hình không nhắc kênh ngoài phạm vi', () => {
    expect(CONTENT_CHANNELS.map((c) => c.value)).toEqual(['facebook_page', 'instagram']);
    const source = readFileSync(resolve(__dirname, '../../components/meta-agent/ContentPlanningScreens.tsx'), 'utf8')
      + readFileSync(resolve(__dirname, './content-planning.ts'), 'utf8');
    expect(source).not.toMatch(/facebook_group|threads|tiktok|youtube/i);
  });

  it('giờ treo tường đổi sang UTC theo múi giờ của khách và hiện lại theo múi giờ đó', () => {
    expect(wallTimeToIso('2027-03-03T19:30', 'Asia/Ho_Chi_Minh')).toBe('2027-03-03T12:30:00.000Z');
    expect(wallTimeToIso('2027-07-01T09:00', 'America/New_York')).toBe('2027-07-01T13:00:00.000Z');
    expect(localTime('2027-03-03T12:30:00.000Z', 'Asia/Ho_Chi_Minh')).toContain('19:30');
  });

  it('tổng tỷ trọng chỉ tính pillar đang bật; giờ đăng phải đúng HH:MM', () => {
    const base = { objective: 'lead' as const, voice_notes: null, examples: [] };
    expect(weightSum([
      { ...base, id: '1', name: 'A', weight_pct: 50, status: 'active' },
      { ...base, id: '2', name: 'B', weight_pct: 30.5, status: 'active' },
      { ...base, id: '3', name: 'C', weight_pct: 40, status: 'archived' },
      { ...base, id: '4', name: 'D', weight_pct: null, status: 'active' },
    ])).toBe(80.5);
    expect(parseTimes('09:00, 19:30')).toEqual(['09:00', '19:30']);
    expect(parseTimes('9:00')).toBeNull();
    expect(parseTimes('')).toBeNull();
  });
});

describe('Content Agent E2: gọi API', () => {
  it('gửi Bearer, không gửi tenant hay người duyệt; 404 cờ tắt thành flag_off', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, rows: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await listPillars('tok', 'c1');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/v1/meta-agent/content/pillars?client_id=c1');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');

    await approveCalendar('tok', 'c1', ['s1']);
    const approveBody = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(approveBody).toEqual({ client_id: 'c1', slot_ids: ['s1'] });

    await proposeCalendar('tok', {
      client_id: 'c1', date_from: '2027-03-01', date_to: '2027-03-07', timezone: 'Asia/Ho_Chi_Minh', channels: ['instagram'],
      posts_per_week: { instagram: 2 }, post_times: ['09:00'], weekdays: [1, 3],
    });
    expect(String((fetchMock.mock.calls[2] as unknown as [string])[0])).toContain('/content/calendar/propose');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'content_planning_disabled' }), { status: 404 })));
    await expect(listPillars('tok', 'c1')).rejects.toMatchObject({ kind: 'flag_off' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'pillar_weight_sum_over_100' }), { status: 409 })));
    const failure = await listPillars('tok', 'c1').catch((e: unknown) => e);
    expect(planningErrorText(failure)).toBe('Tổng tỷ trọng các pillar đang bật vượt 100%.');
  });
});
