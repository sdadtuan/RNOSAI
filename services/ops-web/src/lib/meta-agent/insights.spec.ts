import { describe, expect, it } from 'vitest';
import {
  agreementView,
  brandInitials,
  changeText,
  countText,
  metricText,
  money,
  upperFirst,
  verifierView,
  weekLabel,
  whoText,
  chatStateView,
  findSetting,
  memoryKindLabel,
  passedView,
  ratioText,
  rateText,
  scoreView,
  sectionLabel,
  settingText,
  usd,
} from './insights';

describe('insights helpers (C21)', () => {
  it('ratioText: null là "Chưa đủ dữ liệu", không phải 0%', () => {
    expect(ratioText('0.5')).toBe('50%');
    expect(ratioText(2 / 3)).toBe('66.7%');
    expect(ratioText(0)).toBe('0%');
    expect(ratioText(null)).toBe('Chưa đủ dữ liệu');
    expect(ratioText('abc')).toBe('Chưa đủ dữ liệu');
  });

  it('rateText luôn kèm cỡ mẫu', () => {
    expect(rateText({ value: 0.5, n: 2 })).toBe('50% (n = 2)');
    expect(rateText({ value: null, n: 0 })).toBe('Chưa đủ dữ liệu (n = 0)');
    expect(rateText(undefined)).toBe('Chưa đủ dữ liệu');
  });

  it('settingText: ngưỡng thiếu là "Chưa chốt", không tự đặt số', () => {
    expect(settingText(undefined)).toBe('Chưa chốt');
    expect(settingText({ key: 'trust_score.min_acceptance_rate', value: null }, 'ratio')).toBe('Chưa chốt');
    expect(settingText({ key: 'trust_score.min_acceptance_rate', value: '0.8' }, 'ratio')).toBe('80%');
    expect(settingText({ key: 'trust_score.window_days', value: 28 }, 'number', ' ngày')).toBe('28 ngày');
    expect(settingText({ key: 'x', value: false })).toBe('Không');
    expect(findSetting([{ key: 'a', value: 1 }], 'a')?.value).toBe(1);
    expect(findSetting(undefined, 'a')).toBeUndefined();
  });

  it('scoreView, passedView: null là "Chưa chốt"', () => {
    expect(scoreView(null)).toEqual({ label: 'Chưa chốt', tone: 'muted' });
    expect(scoreView('0.75').label).toBe('75%');
    expect(passedView(null).label).toBe('Chưa chốt');
    expect(passedView(true)).toEqual({ label: 'Đạt', tone: 'ok' });
    expect(passedView(false)).toEqual({ label: 'Không đạt', tone: 'error' });
  });

  it('agreementView chỉ so khi đã có quyết định thật', () => {
    expect(agreementView({ matched: false, agreement: null }).label).toBe('Chưa có quyết định thật');
    expect(agreementView({ matched: true, agreement: null }).label).toBe('Chưa có quyết định thật');
    expect(agreementView({ matched: true, agreement: true }).tone).toBe('ok');
    expect(agreementView({ matched: true, agreement: false }).tone).toBe('warn');
  });

  it('chatStateView theo trạng thái hạn mức từ máy chủ', () => {
    expect(chatStateView('ok').label).toBe('Trong hạn mức');
    expect(chatStateView('warn').label).toBe('Cảnh báo');
    expect(chatStateView('light_only').label).toBe('Chỉ dùng mô hình nhẹ');
    expect(chatStateView('stopped').tone).toBe('error');
    expect(chatStateView(null).label).toBe('Chưa chốt');
  });

  it('nhãn và tiền', () => {
    expect(memoryKindLabel('decision')).toBe('Quyết định đã có');
    expect(memoryKindLabel('unknown_kind')).toBe('unknown_kind');
    expect(sectionLabel('next_step')).toBe('Bước tiếp');
    expect(usd('1.5')).toBe('$1.50');
    expect(usd(null)).toBe('Chưa chốt');
  });
});

describe('báo cáo khách theo mẫu', () => {
  it('tiền theo tiền tệ của ad account, định dạng Việt Nam; thiếu số hoặc tiền tệ thì "Chưa đủ dữ liệu"', () => {
    expect(money(130000, 'VND')).toBe('130.000 ₫');
    expect(money('377861.32', 'vnd')).toBe('377.861 ₫');
    expect(money(12.5, 'USD')).toMatch(/12,50/);
    expect(money(null, 'VND')).toBe('Chưa đủ dữ liệu');
    expect(money(1000, null)).toBe('Chưa đủ dữ liệu');
    expect(money('abc', 'VND')).toBe('Chưa đủ dữ liệu');
    expect(countText(1197)).toBe('1.197');
    expect(countText(null)).toBe('Chưa đủ dữ liệu');
  });

  it('CPQL luôn "Chưa chốt" (chưa có ngưỡng điểm lead); lead là số đếm', () => {
    expect(metricText({ key: 'cpql', current: 100, previous: 90, kind: 'money' }, 'current', 'VND')).toBe('Chưa chốt');
    expect(metricText({ key: 'leads', current: 12, previous: null, kind: 'count' }, 'previous', 'VND')).toBe('Chưa đủ dữ liệu');
    expect(metricText({ key: 'spend', current: '5000000', previous: null, kind: 'money' }, 'current', 'VND')).toBe('5.000.000 ₫');
  });

  it('nhãn tuần, cũ → mới, ai làm', () => {
    expect(weekLabel({ from: '2026-12-08', to: '2026-12-14' })).toBe('08/12 – 14/12/2026');
    expect(weekLabel(null)).toBe('Chưa chốt');
    expect(changeText({ old: 5000000, new: 4600000 }, 'VND')).toBe('5.000.000 ₫ → 4.600.000 ₫');
    expect(changeText({ old: 'active', new: 'pause' }, 'VND')).toBe('Đang chạy → Tạm dừng');
    expect(changeText({ old: null, new: 'pause' }, 'VND')).toBe('Chưa chốt');
    expect(whoText({ playbook_code: 'PB-04', roles: ['approver'] })).toBe('Agent (PB-04) đề xuất · Approver duyệt, làm thủ công');
    expect(whoText({ playbook_code: null, roles: [] })).toBe('Agent đề xuất · Người duyệt duyệt, làm thủ công');
  });

  it('Verifier không bao giờ hiện "số khớp" khi chưa kiểm; logo chữ; viết hoa chữ đầu', () => {
    expect(verifierView('not_checked').label).toBe('Verifier: chưa kiểm báo cáo này');
    expect(verifierView(undefined).label).not.toContain('khớp');
    expect(verifierView('ok').label).toContain('số khớp');
    expect(brandInitials('agency mẫu')).toBe('AM');
    expect(brandInitials(null)).toBe('—');
    expect(upperFirst('chưa đủ 30 quyết định')).toBe('Chưa đủ 30 quyết định');
    expect(upperFirst('  ')).toBe('');
  });
});
