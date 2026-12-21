import { describe, expect, it } from 'vitest';
import { changeErrorText, changeStatusText, changeText, portalChangesEnabled, type PortalChange } from './meta-changes';

const row: PortalChange = {
  id: 'c1',
  status: 'SUCCESS',
  source: 'agent',
  action: 'budget_change',
  object_level: 'adset',
  old_value: 500000,
  new_value: 600000,
  currency: 'VND',
  executed_at: '2026-12-01T03:00:00Z',
  parent_cr_id: null,
};

describe('portal: thay đổi đã thực hiện (GĐ3 D13)', () => {
  it('chỉ bật khi có cả cờ tóm tắt portal và cờ trang GĐ3', () => {
    expect(portalChangesEnabled({})).toBe(false);
    expect(portalChangesEnabled({ NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: '1' })).toBe(false);
    expect(portalChangesEnabled({ NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED: '1' })).toBe(false);
    expect(
      portalChangesEnabled({ NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED: 'true', NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED: 'on' }),
    ).toBe(true);
  });

  it('mô tả thay đổi bằng lời cho khách, không có trường nội bộ', () => {
    const text = changeText(row);
    expect(text).toContain('Đổi ngân sách nhóm quảng cáo');
    expect(text).toContain('VND');
    expect(text).not.toMatch(/R[0-4]|approver|policy/i);
    expect(changeText({ ...row, source: 'rollback' })).toContain('hoàn tác');
  });

  it('mã hành động thật của CR (increase_budget, pause_adset…) có chữ riêng; mã lạ là "Điều chỉnh"', () => {
    expect(changeText({ ...row, action: 'increase_budget', object_level: 'campaign' })).toMatch(/^Tăng ngân sách chiến dịch: 500\.000 → 600\.000 VND$/);
    expect(changeText({ ...row, action: 'decrease_budget' })).toMatch(/^Giảm ngân sách/);
    expect(changeText({ ...row, action: 'set_daily_budget' })).toMatch(/^Đổi ngân sách ngày/);
    expect(changeText({ ...row, action: 'pause_adset', old_value: 'ACTIVE', new_value: 'PAUSED', currency: null })).toMatch(/^Tạm dừng nhóm quảng cáo/);
    expect(changeText({ ...row, action: 'rename' })).toMatch(/^Điều chỉnh/);
  });

  it('nhãn trạng thái tiếng Việt', () => {
    expect(changeStatusText('ROLLED_BACK')).toBe('Đã hoàn tác');
    expect(changeStatusText('MONITORING')).toBe('Đang theo dõi kết quả');
  });

  it('cờ máy chủ tắt thì ẩn phần này; lỗi khác báo rõ', () => {
    expect(changeErrorText(404, 'portal_summary_disabled')).toBe('off');
    expect(changeErrorText(404, 'gd3_cr_disabled')).toBe('off');
    expect(changeErrorText(401, 'unauthorized')).toContain('Đăng nhập lại');
    expect(changeErrorText(502, 'gd3_unavailable')).toContain('Không tải được');
  });
});
