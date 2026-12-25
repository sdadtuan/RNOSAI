const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERIAL_ID = /^[1-9]\d*$/;

export function seoAgentListFilters(scope: { customerId: string; projectId: string }): {
  customer_id: string;
  project_id?: string;
  seo_project_id?: string;
} {
  const projectId = scope.projectId.trim();
  if (!projectId) return { customer_id: scope.customerId };
  if (SERIAL_ID.test(projectId)) return { customer_id: scope.customerId, seo_project_id: projectId };
  if (UUID_RE.test(projectId)) return { customer_id: scope.customerId, project_id: projectId };
  return { customer_id: scope.customerId, project_id: projectId };
}

export function mergeGeoPrompts<T extends { promptText: string }>(current: T[], loaded: T[]): T[] {
  if (!loaded.length) return current;
  const seen = new Set(current.map((row) => row.promptText.trim()).filter(Boolean));
  const extra: T[] = [];
  for (const row of loaded) {
    const key = row.promptText.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    extra.push(row);
  }
  return extra.length ? [...current, ...extra] : current;
}

export function unknownIndustryPromptNotice(industry: string, loadedCount: number): string {
  if (loadedCount > 0) return '';
  return `Chưa có prompt mẫu cho ngành "${industry.trim()}". Giữ nguyên prompt đang có trên form.`;
}

export function countValidTrackedKeywords(rows: Array<{ keyword: string }>): number {
  return rows.filter((row) => row.keyword.trim()).length;
}
