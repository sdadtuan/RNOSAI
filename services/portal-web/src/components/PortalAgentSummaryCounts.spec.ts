import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CHANGES_NOTE } from '../lib/portal/meta-changes';
import { PortalAgentSummaryCounts } from './PortalAgentSummaryCounts';

describe('portal: thẻ "Tháng này" (GĐ3 D11 A3)', () => {
  const out = renderToStaticMarkup(createElement(PortalAgentSummaryCounts, { counts: { accepted: 3, pending: 1 } }));

  it('câu chú thích đúng cả khi L2 tự áp dụng; không còn câu "agent chỉ đề xuất"', () => {
    expect(out).toContain(CHANGES_NOTE);
    expect(out).not.toContain('agent chỉ đề xuất');
    expect(out).not.toContain('Mọi thay đổi trên quảng cáo đều do đội ngũ duyệt và làm');
  });

  it('không lộ mức tự chủ (autonomy_level / L0..L3)', () => {
    expect(out).not.toMatch(/autonomy|\bL[0-3]\b/i);
  });

  it('số đếm giữ nguyên', () => {
    expect(out).toContain('Đề xuất đã duyệt và làm: <b>3</b> · Đang xem xét: <b>1</b>');
  });
});
