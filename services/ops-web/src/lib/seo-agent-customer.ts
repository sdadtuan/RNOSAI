export type SeoAgentCustomerRow = {
  customer_id?: string | null;
  customer_label?: string | null;
  customer_project_name?: string | null;
  customer_link_status?: string | null;
  customer_name?: string | null;
};

export function seoAgentCustomerPrimary(row: SeoAgentCustomerRow): string {
  if (row.customer_link_status === 'mismatch') return 'Liên kết không khớp';
  if (row.customer_link_status === 'ok' && row.customer_label) return row.customer_label;
  return 'Chưa xác định khách hàng';
}

export function seoAgentCustomerSecondary(row: SeoAgentCustomerRow): string {
  if (row.customer_link_status !== 'ok') return '';
  return String(row.customer_project_name ?? '').trim();
}

export function seoAgentCustomerHref(row: SeoAgentCustomerRow): string | null {
  const id = String(row.customer_id ?? '').trim();
  if (row.customer_link_status !== 'ok' || !/^[1-9]\d*$/.test(id)) return null;
  return `/seo/clients/${id}`;
}

export function seoAgentSiteOptionLabel(site: {
  domain?: string | null;
  customer_id?: string | null;
  customer_name?: string | null;
}): string {
  const domain = String(site.domain ?? '').trim();
  const customerId = String(site.customer_id ?? '').trim();
  const customerName = String(site.customer_name ?? '').trim();
  if (!customerId || !customerName) return domain;
  return `${domain} · ${customerName} (#${customerId})`;
}
