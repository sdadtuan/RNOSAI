import { describe, expect, it } from 'vitest';
import {
  agreementView,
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
