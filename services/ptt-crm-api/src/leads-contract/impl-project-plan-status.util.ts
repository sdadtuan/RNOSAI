/** Project statuses where plan CR flow must not change crm_impl_projects.status. */
export const IMPL_PROJECT_EXECUTION_STATUSES = new Set(['DANG_TRIEN_KHAI', 'COMPLETED', 'CANCELLED']);

export function implProjectExecutionLocked(status: string, tasksActivatedAt: unknown): boolean {
  const s = String(status ?? '').trim();
  if (IMPL_PROJECT_EXECUTION_STATUSES.has(s)) return true;
  return tasksActivatedAt != null && String(tasksActivatedAt).trim() !== '';
}

/** Whether a plan workflow step may set project status (never for CR; never after task activation). */
export function mayUpdateImplProjectPlanStatus(
  currentStatus: string,
  isChangeRequest: boolean,
  tasksActivatedAt: unknown,
): boolean {
  if (isChangeRequest) return false;
  return !implProjectExecutionLocked(currentStatus, tasksActivatedAt);
}