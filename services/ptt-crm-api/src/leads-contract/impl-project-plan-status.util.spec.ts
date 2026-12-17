import {
  implProjectExecutionLocked,
  mayUpdateImplProjectPlanStatus,
} from './impl-project-plan-status.util';

describe('impl project plan status (CR / post-activation)', () => {
  it('locks when DANG_TRIEN_KHAI or tasks_activated_at set', () => {
    expect(implProjectExecutionLocked('DANG_TRIEN_KHAI', null)).toBe(true);
    expect(implProjectExecutionLocked('DA_DUYET_KE_HOACH', '2026-11-20T10:00:00.000Z')).toBe(true);
    expect(implProjectExecutionLocked('DA_DUYET_KE_HOACH', null)).toBe(false);
  });

  it('CR approve must not change project status', () => {
    expect(mayUpdateImplProjectPlanStatus('DANG_TRIEN_KHAI', true, null)).toBe(false);
    expect(mayUpdateImplProjectPlanStatus('DA_DUYET_KE_HOACH', true, null)).toBe(false);
  });

  it('initial plan flow may update status before activation', () => {
    expect(mayUpdateImplProjectPlanStatus('CHO_CEO_DUYET_KE_HOACH', false, null)).toBe(true);
    expect(mayUpdateImplProjectPlanStatus('DANG_TRIEN_KHAI', false, null)).toBe(false);
  });
});