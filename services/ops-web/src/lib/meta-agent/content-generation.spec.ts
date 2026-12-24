import { readFileSync } from 'fs';
import { resolve } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { complianceScheduleText, verdictLabel } from './content-generation';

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
