export type SeoWorkspaceNavLink = {
  href: string;
  label: string;
};

export type SeoWorkspaceNavGroup = {
  id: 'profile' | 'audit' | 'plan' | 'content' | 'monitor' | 'advanced';
  label: string;
  links: SeoWorkspaceNavLink[];
};

export type SeoClientLike = {
  customer_id: number | string;
  customer_name: string;
  domains?: string[] | null;
};

export const SEO_STATUS_LABELS_VI: Record<string, string> = {
  detected: 'Đã phát hiện',
  idea: 'Ý tưởng',
  researching: 'Đang nghiên cứu',
  brief_ready: 'Brief sẵn sàng',
  in_writing: 'Đang viết',
  seo_review: 'Duyệt SEO',
  aeo_review: 'Duyệt AEO',
  technical_review: 'Duyệt kỹ thuật',
  client_review: 'Khách duyệt',
  pending_review: 'Chờ duyệt',
  pending: 'Chờ duyệt',
  pending_approval: 'Chờ duyệt',
  approved: 'Đã duyệt',
  rejected: 'Từ chối',
  published: 'Đã xuất bản',
  monitoring: 'Đang theo dõi',
  refresh_required: 'Cần làm mới',
  draft: 'Nháp',
  active: 'Đang chạy',
  archived: 'Lưu trữ',
  expired: 'Hết hạn',
  open: 'Đang mở',
  in_progress: 'Đang xử lý',
  resolved: 'Đã xử lý',
  failed: 'Thất bại',
  success: 'Thành công',
  skipped: 'Bỏ qua',
  connected: 'Đã kết nối',
  disconnected: 'Chưa kết nối',
  good: 'Tốt',
  warn: 'Cảnh báo',
  bad: 'Kém',
  missing: 'Thiếu',
  ok: 'Đủ',
};

const SEO_WORKSPACE_NAV_GROUPS: SeoWorkspaceNavGroup[] = [
  {
    id: 'profile',
    label: '01. Hồ sơ & dữ liệu',
    links: [
      { href: '/seo/hub', label: 'Tổng quan dự án' },
      { href: '/seo/clients', label: 'Website / domain / GSC-GA4' },
    ],
  },
  {
    id: 'audit',
    label: '02. Audit & nghiên cứu',
    links: [
      { href: '/seo/technical', label: 'Technical Audit & CWV' },
      { href: '/seo/research', label: 'Research / Keywords' },
      { href: '/seo/aeo', label: 'AEO' },
      { href: '/seo/authority', label: 'Đối thủ' },
    ],
  },
  {
    id: 'plan',
    label: '03. Kế hoạch & KPI',
    links: [
      { href: '/seo/strategy', label: 'Strategy & KPI' },
      { href: '/seo/governance', label: 'Goal & quản trị' },
    ],
  },
  {
    id: 'content',
    label: '04. Nội dung & triển khai',
    links: [
      { href: '/seo/content', label: 'Content Pipeline' },
      { href: '/seo/cms', label: 'CMS & duyệt bài' },
      { href: '/seo/freshness', label: 'Làm mới nội dung' },
    ],
  },
  {
    id: 'monitor',
    label: '05. Theo dõi & báo cáo',
    links: [
      { href: '/seo/ranks', label: 'Thứ hạng' },
      { href: '/seo/reports', label: 'Báo cáo & Excel' },
      { href: '/seo/agent', label: 'Cảnh báo' },
    ],
  },
  {
    id: 'advanced',
    label: 'Nâng cao / Cài đặt',
    links: [
      { href: '/seo/automations', label: 'Automations' },
      { href: '/seo/experiments', label: 'Experiments' },
      { href: '/seo/bi', label: 'BI' },
      { href: '/seo/gate-a', label: 'Gate A' },
    ],
  },
];

export function buildSeoWorkspaceNavGroups(): SeoWorkspaceNavGroup[] {
  return SEO_WORKSPACE_NAV_GROUPS.map((group) => ({
    ...group,
    links: group.links.map((link) => ({ ...link })),
  }));
}

export function flattenSeoWorkspaceLinks(groups: SeoWorkspaceNavGroup[] = buildSeoWorkspaceNavGroups()): SeoWorkspaceNavLink[] {
  return groups.flatMap((group) => group.links);
}

function seoCustomerIdFromPath(pathname: string): string {
  const match = /^\/seo\/clients\/(\d+)(?:\/|$)/.exec(pathname);
  return match ? match[1] : '';
}

export function withSeoWorkspaceHref(
  href: string,
  scope: { customerId?: string | null; siteId?: string | null; pathname?: string; search?: string },
): string {
  const [path, existing] = href.split('?');
  const query = new URLSearchParams(existing ?? '');
  const current = new URLSearchParams(scope.search ?? '');
  const customerId =
    (scope.customerId ?? '').trim() ||
    current.get('customer_id') ||
    seoCustomerIdFromPath(scope.pathname ?? '');
  const siteId = (scope.siteId ?? '').trim() || current.get('site_id') || '';
  if (customerId && !query.has('customer_id')) query.set('customer_id', customerId);
  if (siteId && !query.has('site_id')) query.set('site_id', siteId);
  if (path.startsWith('/seo/agent')) {
    for (const [key, value] of current.entries()) {
      if (key === 'customer_id' || key === 'site_id') continue;
      if (value && !query.has(key)) query.set(key, value);
    }
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

export function primarySeoDomain(domains: string[] | null | undefined): string {
  const first = (domains ?? []).map((item) => String(item ?? '').trim()).find(Boolean);
  return first ?? '';
}

export function formatSeoProjectLabel(input: {
  name?: string | null;
  domain?: string | null;
  customerId?: number | string | null;
  duplicateName?: boolean;
}): string {
  const name = String(input.name ?? '').trim();
  const domain = String(input.domain ?? '').trim();
  const id = input.customerId != null && String(input.customerId).trim() ? String(input.customerId).trim() : '';
  if (!name && !domain) return id ? `Khách hàng #${id}` : 'Chưa chọn dự án';
  const base = name && domain ? `${name} — ${domain}` : name || domain;
  if (input.duplicateName && id) return `${base} (#${id})`;
  return base;
}

export function seoClientOptionLabel(client: SeoClientLike, clients: SeoClientLike[] = []): string {
  const name = String(client.customer_name ?? '').trim();
  const duplicateName =
    Boolean(name) &&
    clients.filter((row) => String(row.customer_name ?? '').trim() === name).length > 1;
  return formatSeoProjectLabel({
    name,
    domain: primarySeoDomain(client.domains),
    customerId: client.customer_id,
    duplicateName,
  });
}

export function seoScopeStatusText(input: {
  name?: string | null;
  domain?: string | null;
  customerId?: number | string | null;
  duplicateName?: boolean;
  periodLabel?: string | null;
}): string {
  const hasProject = Boolean(String(input.name ?? '').trim() || String(input.domain ?? '').trim() || String(input.customerId ?? '').trim());
  const project = hasProject
    ? formatSeoProjectLabel({
        name: input.name,
        domain: input.domain,
        customerId: input.customerId,
        duplicateName: input.duplicateName,
      })
    : 'toàn bộ dự án';
  const period = String(input.periodLabel ?? '').trim();
  return period ? `Đang xem: ${project} · Kỳ đo: ${period}` : `Đang xem: ${project}`;
}

export function seoStatusLabelVi(status: string | null | undefined): string {
  if (status == null || String(status).trim() === '') return '—';
  const key = String(status).trim();
  return SEO_STATUS_LABELS_VI[key] ?? SEO_STATUS_LABELS_VI[key.toLowerCase()] ?? key;
}

export function seoPeriodLabelFromSearch(search: string | null | undefined): string {
  const query = new URLSearchParams(search ?? '');
  const days = query.get('days');
  if (days && /^\d+$/.test(days)) return `${days} ngày`;
  const period = (query.get('period') ?? '').trim();
  return period;
}
