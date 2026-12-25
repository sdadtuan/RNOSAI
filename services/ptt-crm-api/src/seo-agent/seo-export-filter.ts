export interface ExportMatch {
  customer_id: string;
  site_id?: string | null;
  seo_project_id?: string | null;
  project_id?: string | null;
  kind?: string | null;
  status: string;
  proposal_type: string;
  created_at: string;
}

export interface ExportMatchFilter {
  customerId: string;
  siteId?: string | null;
  seoProjectIds?: string[];
  statuses?: string[];
  types?: string[];
  from?: string | null;
  to?: string | null;
}

function nextSaigonMorning(iso: string): number {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + 1));
  return Date.parse(`${date.toISOString().slice(0, 10)}T00:00:00+07:00`);
}

function isAlert(row: ExportMatch): boolean {
  return row.proposal_type === 'alert' || row.kind === 'alert';
}

/** Same window the export SQL uses: Asia/Ho_Chi_Minh, inclusive of both dates. */
export function itemMatchesExport(row: ExportMatch, filter: ExportMatchFilter): boolean {
  if (row.customer_id !== filter.customerId) return false;
  if (filter.siteId && row.site_id !== filter.siteId) return false;
  if (filter.seoProjectIds?.length) {
    const onSelectedSite = filter.seoProjectIds.includes(String(row.seo_project_id ?? ''));
    const sitelessUnscoped = !row.site_id && !row.seo_project_id && !filter.siteId;
    if (!onSelectedSite && !sitelessUnscoped) return false;
  }
  if (filter.statuses?.length && !filter.statuses.includes(row.status)) return false;
  const created = Date.parse(row.created_at);
  if (filter.from && created < Date.parse(`${filter.from}T00:00:00+07:00`)) return false;
  if (filter.to && created >= nextSaigonMorning(filter.to)) return false;
  const types = filter.types ?? [];
  if (!types.length) return true;
  const proposal = !isAlert(row) && row.proposal_type !== 'report' && row.proposal_type !== 'report_narrative';
  return (types.includes('proposals') && proposal)
    || (types.includes('alerts') && isAlert(row))
    || (types.includes('links') && row.proposal_type === 'internal_links')
    || (types.includes('weekly') && row.proposal_type === 'report');
}
