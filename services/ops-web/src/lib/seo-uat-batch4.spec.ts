import { describe, expect, it } from 'vitest';
import {
  REAPPROVAL_WARNING,
  detectSeoEscalation,
  diffVersionText,
  displayStaffName,
  formatIctDateTime,
  parseBriefForm,
  serializeBriefForm,
} from './seo-uat-batch4';

describe('SEO UAT batch 4 ops-web', () => {
  it('S5-27 maps legacy brief JSON to Vietnamese form fields without dropping extras', () => {
    const parsed = parseBriefForm({
      primary_topic: 'thiết kế website',
      sections: ['H2 lợi ích', 'H3 quy trình'],
      checklist: ['Heading theo câu hỏi'],
      legacy_flag: true,
    });
    expect(parsed.form.primary_keyword).toBe('thiết kế website');
    expect(parsed.form.outline).toContain('H2 lợi ích');
    const saved = serializeBriefForm(
      { ...parsed.form, search_intent: 'commercial', target_audience: 'SME', target_length: '900' },
      parsed.extras,
      { primary_topic: 'thiết kế website', checklist: ['Heading theo câu hỏi'], legacy_flag: true },
    );
    expect(saved.search_intent).toBe('commercial');
    expect(saved.legacy_flag).toBe(true);
    expect(saved.checklist).toEqual(['Heading theo câu hỏi']);
  });

  it('S5-28 hides raw staff ids and formats ICT timestamps', () => {
    expect(displayStaffName('12')).toBe('Không rõ tên');
    expect(displayStaffName('12', 'Trần Bình')).toBe('Trần Bình');
    expect(formatIctDateTime('2026-12-24T17:30:00.000Z')).toBe('25/12/2026 00:30 ICT (UTC+7)');
    expect(diffVersionText('A', 'B').map((row) => row.kind)).toEqual(['del', 'add']);
  });

  it('S5-29 uses the reapproval warning copy', () => {
    expect(REAPPROVAL_WARNING).toBe('Đã chỉnh sửa sau khi duyệt — cần duyệt lại');
  });

  it('S5-04 flags escalation for bulk redirects, site structure, and cost', () => {
    const flagged = detectSeoEscalation({
      title: 'Đổi cấu trúc site',
      payload: { site_structure_change: true, estimated_cost_usd: 15 },
    });
    expect(flagged.required).toBe(true);
    expect(flagged.reasons.length).toBeGreaterThan(0);
  });
});
