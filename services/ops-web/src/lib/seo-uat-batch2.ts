/** Inclusive ICT calendar window used by SEO Excel export: from 00:00+07 through 23:59:59.999+07. */
export function seoExportDateBounds(from: string, to: string): { start: string; endExclusive: string } {
  const [year, month, day] = to.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  return {
    start: `${from}T00:00:00+07:00`,
    endExclusive: `${next}T00:00:00+07:00`,
  };
}

export function seoExportIncludesAlert(row: {
  customerId: string;
  siteId: string | null;
  seoProjectId: string | null;
  projectId: string | null;
  kind: string;
  proposalType: string;
}, filter: { customerId: string; siteId?: string; seoProjectIds: string[] }): boolean {
  if (row.customerId !== filter.customerId) return false;
  if (filter.siteId && row.siteId !== filter.siteId) return false;
  if (row.kind !== 'alert' && row.proposalType !== 'alert') return false;
  if (!filter.seoProjectIds.length) return true;
  if (row.seoProjectId && filter.seoProjectIds.includes(row.seoProjectId)) return true;
  return !row.siteId && !row.seoProjectId && !filter.siteId;
}
