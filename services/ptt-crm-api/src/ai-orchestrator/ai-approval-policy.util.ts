import type { AiMode } from './ai-orchestrator.types';

/**
 * Approval policy for AI-orchestrated deals.
 *
 * - `standard_chain`: manual deals keep the existing chains untouched
 *   (quote: Sales Manager / AM Lead / AD / Finance / GDKD / Legal; contract: AM submits → CEO;
 *   marketing plan: owner → CEO).
 * - `ceo_only`: AI-orchestrated deals (ai_draft / ai_auto) go straight to ONE CEO approval package
 *   (solution + quote + contract + marketing plan + summary). AM / AM Lead / marketing leader / GDKD
 *   steps are skipped. On CEO approval the orchestrator submits+approves the contract on the CEO's
 *   behalf (actor = CEO email) and records the marketing plan approval with the same actor.
 */
export type AiApprovalPolicy = 'standard_chain' | 'ceo_only';

export function resolveApprovalPolicy(dealMode: AiMode): AiApprovalPolicy {
  return dealMode === 'manual' ? 'standard_chain' : 'ceo_only';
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
