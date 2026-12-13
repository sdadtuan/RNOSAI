import { ForbiddenException } from '@nestjs/common';

/** Position codes allowed to approve automation and edit cost caps. */
export interface AutomationApproverStaff {
  position_code?: string | null;
}

export function normalizePositionCode(code: string | null | undefined): string {
  return String(code ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** ceo, ceo-* and ceo_*. admin / super-admin are not included. */
export function isCeoAutomationPosition(positionCode: string | null | undefined): boolean {
  const code = normalizePositionCode(positionCode);
  return code === 'ceo' || code.startsWith('ceo-') || code.startsWith('ceo_');
}

/** Marketing Leader code mkl only. mkt-01 and mkt01 stay out until confirmed. */
export function isMklAutomationPosition(positionCode: string | null | undefined): boolean {
  return normalizePositionCode(positionCode) === 'mkl';
}

export function automationPositionCode(
  staff: AutomationApproverStaff | string | null | undefined,
): string | null {
  if (typeof staff === 'string' || staff == null) return staff ?? null;
  return staff.position_code ?? null;
}

export function isAutomationApprover(
  staff: AutomationApproverStaff | string | null | undefined,
): boolean {
  const code = automationPositionCode(staff);
  return isCeoAutomationPosition(code) || isMklAutomationPosition(code);
}

/** SQL predicate for position code. Same four cases as isAutomationApprover. */
export function automationApproverSql(codeExpr: string): string {
  const normalized = `lower(replace(${codeExpr}, ' ', ''))`;
  return `(
            ${normalized} = 'ceo'
            OR ${normalized} LIKE 'ceo-%'
            OR ${normalized} LIKE 'ceo_%'
            OR ${normalized} = 'mkl'
          )`;
}

/** Approve, reject, activate, and budget edits share this check. Nest maps it to HTTP 403. */
export function assertAutomationApprover(
  staff: AutomationApproverStaff | string | null | undefined,
  error = 'approver_required',
): void {
  if (isAutomationApprover(staff)) return;
  throw new ForbiddenException({ error, position_code: automationPositionCode(staff) });
}
