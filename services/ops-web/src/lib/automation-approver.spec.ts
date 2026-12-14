import { describe, expect, it } from 'vitest';
import { isAutomationApprover, isAutomationWorkerEnabled } from './automation-approver';

describe('isAutomationApprover', () => {
  it('trusts the session flag and does not infer a role from position_code', () => {
    expect(isAutomationApprover({ is_automation_approver: true })).toBe(true);
    expect(isAutomationApprover({ is_automation_approver: false })).toBe(false);
    expect(isAutomationApprover({ position_code: 'ceo' } as { is_automation_approver?: boolean })).toBe(false);
    expect(isAutomationApprover({ position_code: 'mkl' } as { is_automation_approver?: boolean })).toBe(false);
    expect(isAutomationApprover(null)).toBe(false);
  });

  it('treats a missing worker flag as enabled and an explicit false as off', () => {
    expect(isAutomationWorkerEnabled({ automation_worker_enabled: false })).toBe(false);
    expect(isAutomationWorkerEnabled({ automation_worker_enabled: true })).toBe(true);
    expect(isAutomationWorkerEnabled({})).toBe(true);
  });
});
