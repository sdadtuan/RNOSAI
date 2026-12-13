/**
 * The API computes this with isAutomationApprover and sends it on the session.
 * Matching ceo / ceo-* / ceo_* / mkl here would drift from that helper.
 */
export function isAutomationApprover(
  staff: { is_automation_approver?: boolean | null } | null | undefined,
): boolean {
  return staff?.is_automation_approver === true;
}

export function isAutomationWorkerEnabled(
  staff: { automation_worker_enabled?: boolean | null } | null | undefined,
): boolean {
  return staff?.automation_worker_enabled !== false;
}
