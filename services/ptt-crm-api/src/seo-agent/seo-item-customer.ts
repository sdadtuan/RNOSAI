export type SeoItemCustomerStatus = 'ok' | 'missing' | 'mismatch';

export type SeoItemCustomerLink = {
  itemCustomerId: string | null;
  siteId: string | null;
  siteCustomerId: string | null;
  seoProjectId: string | null;
  projectCustomerId: string | null;
};

export type SeoItemCustomerView = {
  status: SeoItemCustomerStatus;
  customerId: string | null;
  customerName: string | null;
  projectName: string | null;
};

function text(value: unknown): string | null {
  const next = String(value ?? '').trim();
  return next ? next : null;
}

export function resolveSeoItemCustomer(link: SeoItemCustomerLink): {
  status: SeoItemCustomerStatus;
  customerId: string | null;
} {
  const itemCustomerId = text(link.itemCustomerId);
  const siteId = text(link.siteId);
  const siteCustomerId = text(link.siteCustomerId);
  const seoProjectId = text(link.seoProjectId);
  const projectCustomerId = text(link.projectCustomerId);
  if (!itemCustomerId || !siteId || !siteCustomerId) {
    return { status: 'missing', customerId: null };
  }
  if (seoProjectId && !projectCustomerId) {
    return { status: 'missing', customerId: null };
  }
  const ids = [itemCustomerId, siteCustomerId, projectCustomerId].filter((id): id is string => Boolean(id));
  if (new Set(ids).size > 1) {
    return { status: 'mismatch', customerId: itemCustomerId };
  }
  return { status: 'ok', customerId: itemCustomerId };
}

export function formatSeoItemCustomerLabel(view: SeoItemCustomerView): { primary: string; secondary: string } {
  if (view.status === 'mismatch') return { primary: 'Liên kết không khớp', secondary: '' };
  if (view.status !== 'ok' || !view.customerId || !view.customerName) {
    return { primary: 'Chưa xác định khách hàng', secondary: '' };
  }
  return {
    primary: `${view.customerName} (#${view.customerId})`,
    secondary: text(view.projectName) ?? '',
  };
}

export function siteFilterLabel(input: {
  domain: string;
  customerId?: string | null;
  customerName?: string | null;
  projectName?: string | null;
  siteId?: string | null;
}): string {
  const domain = text(input.domain) ?? '';
  const customerId = text(input.customerId);
  const customerName = text(input.customerName);
  const projectName = text(input.projectName);
  const siteId = text(input.siteId);
  const shortId = siteId ? siteId.replace(/-/g, '').slice(0, 8) : '';
  const parts = [domain];
  if (projectName) parts.push(projectName);
  if (shortId) parts.push(`#${shortId}`);
  if (customerId && customerName) parts.push(`${customerName} (#${customerId})`);
  return parts.filter(Boolean).join(' · ');
}

export function attachSeoItemCustomers<T extends Record<string, unknown>>(
  rows: T[],
  lookup: {
    customers: Map<string, { name: string; code: string | null }>;
    projects: Map<string, { customerId: string; name: string }>;
    sites?: Map<string, { customerId: string | null }>;
    allowedCustomerIds?: Set<string> | null;
  },
): Array<T & {
  customer_name: string | null;
  customer_code: string | null;
  customer_label: string;
  customer_project_name: string | null;
  customer_link_status: SeoItemCustomerStatus;
  site_customer_id: string | null;
}> {
  return rows.map((row) => {
    const site = row.site && typeof row.site === 'object' ? row.site as Record<string, unknown> : null;
    const siteId = text(row.site_id) ?? text(site?.id);
    const seoProjectId = text(row.seo_project_id) ?? text(site?.seo_project_id);
    const project = seoProjectId ? lookup.projects.get(seoProjectId) : undefined;
    const siteCustomerId =
      text(row.site_customer_id) ??
      (siteId ? text(lookup.sites?.get(siteId)?.customerId) : null);
    const resolved = resolveSeoItemCustomer({
      itemCustomerId: text(row.customer_id),
      siteId,
      siteCustomerId,
      seoProjectId,
      projectCustomerId: project?.customerId ?? null,
    });
    const allowed = lookup.allowedCustomerIds;
    const visibleId = resolved.customerId && (!allowed || allowed.has(resolved.customerId))
      ? resolved.customerId
      : null;
    const customer = visibleId ? lookup.customers.get(visibleId) : undefined;
    const status: SeoItemCustomerStatus =
      resolved.status === 'ok' && !customer ? 'missing' : resolved.status;
    const projectName =
      status === 'ok'
        ? text(row.project_name) ?? text(site?.project_name) ?? text(project?.name)
        : null;
    const label = formatSeoItemCustomerLabel({
      status,
      customerId: status === 'ok' ? visibleId : null,
      customerName: status === 'ok' ? customer?.name ?? null : null,
      projectName,
    });
    return {
      ...row,
      site_customer_id: siteCustomerId,
      customer_name: status === 'ok' ? customer?.name ?? null : null,
      customer_code: status === 'ok' ? customer?.code ?? null : null,
      customer_label: label.primary,
      customer_project_name: label.secondary || null,
      customer_link_status: status,
    };
  });
}
