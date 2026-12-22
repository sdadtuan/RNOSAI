import { ForbiddenException } from '@nestjs/common';
import {
  AutomationApproverStaff,
  automationPositionCode,
  isAutomationApprover,
} from '../automation-engine/automation-approver.util';
import { isAccountManagerPosition } from '../b2b-projects/b2b-director.util';

/**
 * Decides SEO Agent items (proposals, weekly reports, monthly commentary), edits site config and key pages, runs the
 * test-run check, and reads the budget preview. CEO / MKL plus Account Manager (acm / kd-01 / kd01).
 * Automation-wide approval and the global cost caps stay with isAutomationApprover.
 */
export function isSeoApprover(staff: AutomationApproverStaff | string | null | undefined): boolean {
  return isAutomationApprover(staff) || isAccountManagerPosition(automationPositionCode(staff));
}

export function assertSeoApprover(
  staff: AutomationApproverStaff | string | null | undefined,
  error = 'approver_required',
): void {
  if (isSeoApprover(staff)) return;
  throw new ForbiddenException({ error, position_code: automationPositionCode(staff) });
}
