/**
 * GĐ3 D6 ChangeRequest approval matrix, twin of ptt_meta/cr_approvals.py (same steps, same order).
 * Signers are decided by the role_code a tenant assigned (spec v2.6 D6, FR-8.3), not by caps.
 * Pure constants and functions: no route, guard or role template changes.
 */
export const CR_APPROVAL_FLAG = 'PTT_META_AGENT_CR_APPROVAL_ENABLED';

export const CR_APPROVAL_ROLE_ADMIN = 'admin_tenant';
export const CR_APPROVAL_ROLE_APPROVER = 'approver';
export const CR_APPROVAL_ROLE_MEDIA_BUYER = 'media_buyer';

/**
 * One entry per signature step; each step lists the role_codes that may sign it, in preference order.
 * R2 media buyer is FR-8.3; approver and admin_tenant also signing R2, and R0/R1 like R2, are proposals.
 */
export const CR_APPROVAL_ROLES_BY_RISK: Readonly<Record<string, readonly (readonly string[])[]>> = {
  R0: [['media_buyer', 'approver', 'admin_tenant']],
  R1: [['media_buyer', 'approver', 'admin_tenant']],
  R2: [['media_buyer', 'approver', 'admin_tenant']],
  R3: [['media_buyer'], ['approver']],
  R4: [['approver'], ['admin_tenant']],
};

/** A CR whose risk is unknown is signed as R4 (proposal: fail-safe). */
export const CR_APPROVAL_FAIL_SAFE_RISK = 'R4';

const RISK_RANK: Readonly<Record<string, number>> = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 };

export function crApprovalRisk(...levels: (string | null | undefined)[]): string {
  const known = levels.filter((level): level is string => typeof level === 'string' && level in RISK_RANK);
  if (known.length === 0) return CR_APPROVAL_FAIL_SAFE_RISK;
  return known.reduce((best, level) => (RISK_RANK[level] > RISK_RANK[best] ? level : best));
}

export function crApprovalSteps(risk: string | null | undefined): readonly (readonly string[])[] {
  const key = risk && CR_APPROVAL_ROLES_BY_RISK[risk] ? risk : CR_APPROVAL_FAIL_SAFE_RISK;
  return CR_APPROVAL_ROLES_BY_RISK[key];
}

/** True when one of the roles fits some step of this risk (ignores steps already signed). */
export function crRoleCanSign(risk: string | null | undefined, roles: readonly string[]): boolean {
  return crApprovalSteps(risk).some((step) => step.some((role) => roles.includes(role)));
}

/** Approver id per step from [approverId, signedRole] in signing order; null marks an open step. */
export function crFilledSteps(risk: string | null | undefined, signatures: readonly (readonly [string, string])[]): (string | null)[] {
  const steps = crApprovalSteps(risk);
  const filled: (string | null)[] = steps.map(() => null);
  for (const [approverId, role] of signatures) {
    const index = steps.findIndex((step, i) => filled[i] === null && step.includes(role));
    if (index >= 0) filled[index] = approverId;
  }
  return filled;
}

/** Role the signer uses: the first open step, in step order, that one of their roles fits. */
export function crRoleForSigner(
  risk: string | null | undefined,
  roles: readonly string[],
  signatures: readonly (readonly [string, string])[],
): string | null {
  const steps = crApprovalSteps(risk);
  const filled = crFilledSteps(risk, signatures);
  for (let i = 0; i < steps.length; i += 1) {
    if (filled[i] !== null) continue;
    const role = steps[i].find((candidate) => roles.includes(candidate));
    if (role) return role;
  }
  return null;
}

/** FR-8.10: writing (GĐ3) and L2 need at least one admin_tenant and one approver in the tenant. */
export function crWriteReadiness(assignments: readonly (readonly [string, string])[]): {
  has_admin: boolean;
  has_approver: boolean;
  write_allowed: boolean;
  missing_roles: string[];
  admin_user_refs: string[];
} {
  const admins = [...new Set(assignments.filter(([, role]) => role === CR_APPROVAL_ROLE_ADMIN).map(([user]) => user))].sort();
  const hasAdmin = admins.length > 0;
  const hasApprover = assignments.some(([, role]) => role === CR_APPROVAL_ROLE_APPROVER);
  const missing: string[] = [];
  if (!hasAdmin) missing.push(CR_APPROVAL_ROLE_ADMIN);
  if (!hasApprover) missing.push(CR_APPROVAL_ROLE_APPROVER);
  return {
    has_admin: hasAdmin,
    has_approver: hasApprover,
    write_allowed: missing.length === 0,
    missing_roles: missing,
    admin_user_refs: admins,
  };
}
