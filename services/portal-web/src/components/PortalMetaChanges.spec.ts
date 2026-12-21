import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CHANGES_NOTE, changesStateFrom, type PortalChange } from '../lib/portal/meta-changes';
import { PortalMetaChangesView } from './PortalMetaChanges';

const row: PortalChange = {
  id: 'c1',
  status: 'MONITORING',
  source: 'agent',
  action: 'budget_change',
  object_level: 'adset',
  old_value: 500000,
  new_value: 450000,
  currency: 'VND',
  executed_at: '2026-12-01T03:00:00Z',
  parent_cr_id: null,
};

const html = (status: number, body: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(PortalMetaChangesView, { state: changesStateFrom(status, body) }));

describe('portal: mục "Thay đổi đã thực hiện" (GĐ3 D14)', () => {
  it('tenant tắt portal_summary_enabled (200 ok:false) → không render mục', () => {
    expect(changesStateFrom(200, { ok: false, error: 'portal_summary_not_enabled' })).toEqual({ kind: 'off' });
    const out = html(200, { ok: false, error: 'portal_summary_not_enabled' });
    expect(out).toBe('');
    expect(out).not.toContain('portal-agent-changes');
    expect(out).not.toContain('Chưa có thay đổi nào');
  });

  it('cờ máy chủ tắt (404 disabled) → ẩn; lỗi khác vẫn hiện lỗi', () => {
    expect(html(404, { error: 'portal_summary_disabled' })).toBe('');
    expect(html(404, { error: 'gd3_cr_disabled' })).toBe('');
    expect(html(502, { error: 'gd3_unavailable' })).toContain('Không tải được');
    expect(changesStateFrom(200, { ok: false, error: 'other' })).toEqual({ kind: 'error', text: expect.any(String) });
  });

  it('câu chữ mới đúng cả khi L2 tự áp dụng; không lộ dữ liệu nội bộ', () => {
    const out = html(200, { ok: true, rows: [{ ...row, autonomy_level: 'L2', risk_level: 'R2', approvals: ['x'] }] });
    expect(out).toContain('portal-agent-changes');
    expect(out).toContain(CHANGES_NOTE);
    expect(CHANGES_NOTE).toContain('tự động trong phạm vi và mức tự chủ đã được duyệt trước');
    expect(out).not.toContain('Mỗi thay đổi đều được đội ngũ duyệt trước khi hệ thống thực hiện');
    expect(out).not.toMatch(/L2|R2|approver|policy|autonomy/i);
    expect(html(200, { ok: true, rows: [] })).toContain('Chưa có thay đổi nào');
  });
});
