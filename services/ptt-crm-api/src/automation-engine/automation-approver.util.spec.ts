import {
  isAutomationApprover,
  isCeoAutomationPosition,
  isMklAutomationPosition,
} from './automation-approver.util';

describe('isAutomationApprover', () => {
  it('accepts ceo, ceo-* , ceo_* and mkl', () => {
    expect(isAutomationApprover({ position_code: 'ceo' })).toBe(true);
    expect(isAutomationApprover({ position_code: 'CEO' })).toBe(true);
    expect(isAutomationApprover('ceo-x')).toBe(true);
    expect(isAutomationApprover('ceo-2')).toBe(true);
    expect(isAutomationApprover('ceo_x')).toBe(true);
    expect(isAutomationApprover('ceo_north')).toBe(true);
    expect(isMklAutomationPosition('mkl')).toBe(true);
    expect(isAutomationApprover({ position_code: ' MKL ' })).toBe(true);
  });

  it('rejects admin, super-admin, and unconfirmed marketing codes', () => {
    for (const code of ['admin', 'super-admin', 'super_admin', 'mkt-01', 'mkt01', 'gdkd-01', '']) {
      expect(isAutomationApprover({ position_code: code })).toBe(false);
      expect(isCeoAutomationPosition(code)).toBe(false);
    }
    expect(isMklAutomationPosition('mkt-01')).toBe(false);
    expect(isMklAutomationPosition('mkt01')).toBe(false);
  });
});
