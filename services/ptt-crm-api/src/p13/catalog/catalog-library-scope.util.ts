/** Build Phạm vi / quote scope_matrix from active crm_service_items (library-only). */

const LEVEL_RANK: Record<string, number> = { basic: 1, standard: 2, advanced: 3 };

export type LibraryScopeItemInput = {
  code: string;
  task: string;
  subtask?: string | null;
  deliverable?: string | null;
  min_level?: string | null;
};

export type LibraryScopeMatrixRow = {
  feature: string;
  basic: string | null;
  standard: string | null;
  advanced: string | null;
};

function cellForLevel(item: LibraryScopeItemInput, level: keyof typeof LEVEL_RANK): string | null {
  const need = LEVEL_RANK[level];
  const have = LEVEL_RANK[String(item.min_level ?? '').toLowerCase()] ?? 99;
  if (have > need) return null;
  const detail = [item.subtask, item.deliverable]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(' · ');
  return detail || '✓';
}

export function scopeMatrixFromLibraryItems(items: LibraryScopeItemInput[]): LibraryScopeMatrixRow[] {
  const rows: LibraryScopeMatrixRow[] = [];
  for (const item of items) {
    const code = String(item.code ?? '').trim();
    const task = String(item.task ?? '').trim();
    if (!code || !task) continue;
    const feature = `${code} — ${task}`;
    rows.push({
      feature,
      basic: cellForLevel(item, 'basic'),
      standard: cellForLevel(item, 'standard'),
      advanced: cellForLevel(item, 'advanced'),
    });
  }
  return rows;
}

export function scopeRowsFromLibraryItems(
  items: LibraryScopeItemInput[],
): Array<{ feature: string; basic_text: string | null; standard_text: string | null; advanced_text: string | null }> {
  return scopeMatrixFromLibraryItems(items).map((row) => ({
    feature: row.feature,
    basic_text: row.basic,
    standard_text: row.standard,
    advanced_text: row.advanced,
  }));
}