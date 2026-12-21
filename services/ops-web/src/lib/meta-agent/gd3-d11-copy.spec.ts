import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  APPROVALS_GD3_NOTICE_TEXT,
  APPROVALS_GD3_NOTICE_TITLE,
  PendingNotice,
} from '@/components/meta-agent/recommendation-parts';
import { changeValueText } from './gd3';

const GD2_NOTICE =
  '<div class="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed"><b>Đề xuất, chưa thực thi</b><span>Agent chỉ đề xuất. Không có thay đổi nào được gửi lên Meta từ trang này. Chấp nhận nghĩa là người phụ trách tự làm trên Ads Manager.</span></div>';

describe('GĐ3 D11 A3: banner Hàng duyệt', () => {
  it('không prop (trang đề xuất GĐ2, Hàng duyệt khi cờ GĐ3 tắt): giữ nguyên từng byte', () => {
    expect(renderToStaticMarkup(createElement(PendingNotice))).toBe(GD2_NOTICE);
    expect(renderToStaticMarkup(createElement(PendingNotice, {}))).toBe(GD2_NOTICE);
  });

  it('Hàng duyệt khi tab CR GĐ3 hiện: câu đúng cả khi L2 tự áp dụng, không lộ mức tự chủ', () => {
    const out = renderToStaticMarkup(createElement(PendingNotice, { context: 'approvals-gd3' }));
    expect(out).toContain('data-testid="maa-not-executed"');
    expect(out).toContain(APPROVALS_GD3_NOTICE_TITLE);
    expect(out).toContain(APPROVALS_GD3_NOTICE_TEXT);
    expect(out).not.toContain('Agent chỉ đề xuất');
    expect(out).not.toMatch(/autonomy|\bL[0-3]\b/i);
  });
});

describe('GĐ3 D11 A3: định dạng tiền CR', () => {
  it('số tiền theo vi-VN', () => {
    expect(changeValueText(5000000, 6100000, 'VND')).toBe('5.000.000 → 6.100.000 VND');
    expect(changeValueText('5000000', '6100000', 'VND')).toBe('5.000.000 → 6.100.000 VND');
    expect(changeValueText(0, 1500.5, 'USD')).toBe('0 → 1.500,5 USD');
  });

  it('giá trị không phải số giữ cách hiện cũ', () => {
    expect(changeValueText('ACTIVE', 'PAUSED', 'VND')).toBe('ACTIVE → PAUSED VND');
    expect(changeValueText(null, 5000000, 'VND')).toBe('Chưa chốt → 5.000.000 VND');
    expect(changeValueText({ a: 1 }, true, 'VND')).toBe('{"a":1} → true VND');
    expect(changeValueText('ACTIVE', 'PAUSED', null)).toBe('ACTIVE → PAUSED');
    expect(changeValueText(5000000, 6100000, null)).toBe('5000000 → 6100000');
  });
});
