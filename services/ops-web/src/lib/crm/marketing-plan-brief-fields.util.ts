function str(v: unknown): string {
  return v == null ? '' : String(v).trim();
}

/** Join brief goal sub-fields into `goals` without re-including the previous aggregate. */
export function joinMarketingPlanGoals(c: Record<string, unknown>): string {
  const parts = [
    str(c.goals_overall),
    str(c.goals_gd1) && `GD1: ${c.goals_gd1}`,
    str(c.goals_gd2) && `GD2: ${c.goals_gd2}`,
    str(c.goals_gd3) && `GD3: ${c.goals_gd3}`,
  ].filter(Boolean) as string[];
  return Array.from(new Set(parts)).join('\n');
}

/** Join brief scope sub-fields into `scope` without re-including the previous aggregate. */
export function joinMarketingPlanScope(c: Record<string, unknown>): string {
  const parts = [str(c.scope_contract), str(c.scope_detail), str(c.scope_client)].filter(Boolean);
  return Array.from(new Set(parts)).join('\n');
}