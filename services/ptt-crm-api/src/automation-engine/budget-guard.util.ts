export type BudgetScope = 'global' | 'customer' | 'project';

export type BudgetProvider =
  | 'openai'
  | 'gemini'
  | 'perplexity'
  | 'dataforseo'
  | 'pagespeed'
  | 'gsc'
  | 'other'
  | 'all';

export interface BudgetCap {
  scope: BudgetScope;
  scopeId: string | null;
  provider: BudgetProvider;
  dailyCapUsd: number | null;
  monthlyCapUsd: number | null;
  active: boolean;
}

export interface BudgetSpend {
  dailyUsd: number;
  monthlyUsd: number;
}

export type BudgetDecision =
  | { allow: true; warn: boolean }
  | { allow: false; reason: 'unconfigured' | 'daily' | 'monthly'; tier: BudgetScope };

/** A refused budget check stops the execution in waiting_budget. It does not count as success. */
export function statusAfterBudget(decision: BudgetDecision): 'ok' | 'waiting_budget' {
  return decision.allow ? 'ok' : 'waiting_budget';
}

const TIER_ORDER: BudgetScope[] = ['global', 'customer', 'project'];

/** PageSpeed and Search Console are free. A missing cap does not block them. */
export const FREE_BUDGET_PROVIDERS = new Set<BudgetProvider>(['pagespeed', 'gsc']);

export function isFreeBudgetProvider(provider: string): boolean {
  return FREE_BUDGET_PROVIDERS.has(provider as BudgetProvider);
}

function pickCap(caps: BudgetCap[], scope: BudgetScope, scopeId: string | null, provider: BudgetProvider): BudgetCap | null {
  const rows = caps.filter((cap) => cap.active && cap.scope === scope && (cap.scopeId ?? null) === scopeId);
  return rows.find((cap) => cap.provider === provider) ?? rows.find((cap) => cap.provider === 'all') ?? null;
}

function over(spend: number, added: number, cap: number | null): boolean {
  if (cap == null) return false;
  return spend + added > cap + 1e-9;
}

function near(spend: number, added: number, cap: number | null, ratio: number): boolean {
  if (cap == null || cap <= 0) return false;
  return (spend + added) / cap >= ratio;
}

/**
 * No hardcoded dollar default.
 * A missing global cap blocks a paid provider.
 * A missing customer cap blocks a paid provider when the run has a customer.
 * PageSpeed and GSC do not require a cap. An explicit cap on them is still enforced.
 * A missing project cap does not invent a zero; an existing project cap is enforced.
 * daily_cap_usd NULL on a paid cap row means that tier is not configured and blocks.
 */
export function evaluateBudget(input: {
  provider: BudgetProvider;
  costUsd: number;
  customerId: string | null;
  projectId: string | null;
  caps: BudgetCap[];
  spend: { global: BudgetSpend; customer: BudgetSpend | null; project: BudgetSpend | null };
  warnRatio?: number;
}): BudgetDecision {
  const ratio = input.warnRatio ?? 0.8;
  let warn = false;
  for (const tier of TIER_ORDER) {
    if (tier === 'customer' && !input.customerId) continue;
    if (tier === 'project' && !input.projectId) continue;
    const scopeId = tier === 'global' ? null : tier === 'customer' ? input.customerId : input.projectId;
    const cap = pickCap(input.caps, tier, scopeId, input.provider);
    if (!cap || cap.dailyCapUsd == null) {
      if (isFreeBudgetProvider(input.provider)) continue;
      if (tier === 'project') continue;
      return { allow: false, reason: 'unconfigured', tier };
    }
    const spend = tier === 'global' ? input.spend.global : tier === 'customer' ? input.spend.customer : input.spend.project;
    const daily = spend?.dailyUsd ?? 0;
    const monthly = spend?.monthlyUsd ?? 0;
    if (over(daily, input.costUsd, cap.dailyCapUsd)) return { allow: false, reason: 'daily', tier };
    if (over(monthly, input.costUsd, cap.monthlyCapUsd)) return { allow: false, reason: 'monthly', tier };
    if (near(daily, input.costUsd, cap.dailyCapUsd, ratio) || near(monthly, input.costUsd, cap.monthlyCapUsd, ratio)) {
      warn = true;
    }
  }
  return { allow: true, warn };
}
