import { readFileSync } from 'fs';
import { resolve } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import {
  complianceScheduleText,
  draftTarget,
  runGeneration,
  verdictLabel,
  type DraftItem,
  type GenerationTarget,
} from './content-generation';

const user = { id: 1, email: 'a@b.c', caps: [{ section: 'crm_facebook_ads', action: 'view' }] } as never;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Content Agent E3: màn Sinh nội dung', () => {
  it('cờ trang Content tắt thì không có mục Sinh nội dung; bật thì có', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(off).not.toContain('maa-content-generation');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(on).toContain('maa-content-generation');
  });

  it('màn nằm sau cờ Content và hiện lý do verifier bằng tiếng Việt', () => {
    const screen = readFileSync(resolve(__dirname, '../../components/meta-agent/ContentGenerationScreen.tsx'), 'utf8');
    expect(screen).toContain('featureEnabled={metaAgentContentEnabled()}');
    expect(screen).toContain('Sinh nội dung');
    expect(screen).toContain('Chạy Compliance');
    expect(screen).toContain('ContentAssetPanel');
    expect(screen).toContain('complianceScheduleText');
    expect(screen).toContain('latestCompliance');
    expect(screen).toContain('Khai báo AI');
    expect(complianceScheduleText({ verdict: 'PASS', results: null, ai_disclosure_required: false, schedule_allowed: true, stale: true }))
      .toBe('Kết quả Compliance đã cũ, cần chạy lại.');
    expect(complianceScheduleText({ verdict: 'PASS', results: null, ai_disclosure_required: false, schedule_allowed: true, stale: false }))
      .toBe('Được lên lịch nội dung.');
    expect(complianceScheduleText({ verdict: 'BLOCK', results: null, ai_disclosure_required: false, schedule_allowed: false, stale: false }))
      .toBe('Không được lên lịch nội dung.');
    expect(verdictLabel('NEEDS_EDIT')).toBe('Cần sửa');
    expect(verdictLabel('BLOCK')).toBe('Chặn');
    expect(screen).not.toMatch(/tiktok|youtube|facebook_group/i);
  });
});

describe('Content Agent E3: chặn sinh lại ngoài ý muốn', () => {
  const empty = { id: 'i1', status: 'draft', caption: null, script: null, variants: [] } as unknown as DraftItem;
  const cases: Array<[GenerationTarget, DraftItem]> = [
    [{ kind: 'caption' }, { ...empty, caption: 'Đã có' }],
    [{ kind: 'reels' }, { ...empty, script: '{}' }],
    [{ kind: 'variants', variable: 'hook' }, { ...empty, variants: [{ id: 'v1', variant_key: 'hook-1', variant_variable: 'hook' }] }],
  ];
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const stub = (...replies: unknown[]) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      if (!replies.length) throw new Error('unexpected fetch');
      return replies.shift();
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const sent = (fetchMock: ReturnType<typeof stub>) => JSON.parse(String(fetchMock.mock.calls[0][1]?.body));

  afterEach(() => vi.unstubAllGlobals());

  it('chọn route theo định dạng của chính item', () => {
    expect(draftTarget({ ...empty, format: 'reel' })).toEqual({ kind: 'reels' });
    expect(draftTarget({ ...empty, format: 'post' })).toEqual({ kind: 'caption' });
  });

  describe.each(cases)('%o', (target, filled) => {
    it('lần đầu không hỏi và không gửi regenerate', async () => {
      const fetchMock = stub(reply(200, { ok: true, item: filled }));
      const confirm = vi.fn(() => true);
      expect((await runGeneration('t', empty, 'c1', target, confirm)).status).toBe('generated');
      expect(confirm).not.toHaveBeenCalled();
      expect(String(fetchMock.mock.calls[0][0])).toContain(`/items/i1/${target.kind}`);
      expect(sent(fetchMock)).not.toHaveProperty('regenerate');
    });

    it('sinh lại chỉ gửi regenerate=true sau khi xác nhận', async () => {
      const fetchMock = stub(reply(200, { ok: true, item: filled }));
      expect(await runGeneration('t', filled, 'c1', target, () => false)).toEqual({ status: 'cancelled' });
      expect(fetchMock).not.toHaveBeenCalled();
      await runGeneration('t', filled, 'c1', target, () => true);
      expect(sent(fetchMock).regenerate).toBe(true);
    });

    it.each([
      [409, { ok: false, error: 'already_generated', generated_at: '2027-01-02T10:00:00+00:00' }],
      [502, { ok: false, error: 'gd3_unavailable' }],
    ])('gặp %i thì tải lại item và trả kết quả đã lưu', async (status, body) => {
      const fetchMock = stub(reply(status, body), reply(200, { ok: true, item: filled }));
      const outcome = await runGeneration('t', empty, 'c1', target, () => true);
      expect(outcome).toMatchObject({ status: 'recovered', item: filled });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toContain('/items/i1?client_id=c1');
      if (status === 409) expect(outcome).toMatchObject({ message: expect.stringContaining('2027') });
    });

    it('502 mà chưa có kết quả thì báo chờ', async () => {
      stub(reply(502, { error: 'gd3_unavailable' }), reply(200, { ok: true, item: empty }));
      expect((await runGeneration('t', empty, 'c1', target, () => true)).status).toBe('pending');
    });
  });

  it('lỗi khác được ném tiếp, không tải lại', async () => {
    const fetchMock = stub(reply(502, { error: 'gd3_rejected' }));
    await expect(runGeneration('t', empty, 'c1', { kind: 'caption' }, () => true)).rejects.toThrow('gd3_rejected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
