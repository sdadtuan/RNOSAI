import type { AiMode } from './ai-orchestrator.types';

/**
 * Approval policy for AI-orchestrated deals.
 *
 * Only `standard_chain` exists: "Giao AI" follows the same CRM chain as "Giao AM" (Sales approves the Solution,
 * the CEO approves the quote, GDKD approves the contract, the CEO approves the marketing and implementation plans).
 * The AI acts as the assignee and never records an approval under any human's name. The old `ceo_only` package
 * policy was dropped.
 */
export type AiApprovalPolicy = 'standard_chain';

export function resolveApprovalPolicy(_dealMode?: AiMode): AiApprovalPolicy {
  return 'standard_chain';
}

export function canActAsFinalReviewer(
  positionCode: string | null | undefined,
  isSuperAdmin: boolean,
  allowedPositions: string[],
): boolean {
  if (isSuperAdmin) return true;
  const code = String(positionCode ?? '').trim().toLowerCase().replace(/\s+/g, '').replace(/_/g, '-');
  if (!code) return false;
  return allowedPositions.map((p) => p.trim().toLowerCase().replace(/\s+/g, '').replace(/_/g, '-')).includes(code);
}
