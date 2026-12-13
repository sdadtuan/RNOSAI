import { describe, expect, it } from 'vitest';
import { isAutomationApprover } from './automation-approver';

describe('isAutomationApprover', () => {
  it('keeps admin and mkt-01 out', () => {
    expect(isAutomationApprover({ position_code: 'ceo' })).toBe(true);
    expect(isAutomationApprover({ position_code: 'mkl' })).toBe(true);
    expect(isAutomationApprover({ position_code: 'super-admin' })).toBe(false);
    expect(isAutomationApprover({ position_code: 'mkt-01' })).toBe(false);
  });
});
