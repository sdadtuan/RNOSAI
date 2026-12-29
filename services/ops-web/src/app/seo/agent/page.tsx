'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub, isSeoApprover } from '@/lib/seo/caps';
import { loadItemCounts, loadSeoItems } from '@/lib/seo-agent-adapter';
import { seoFetch } from '@/lib/seo-agent-api';
import { isUnavailable, type ItemCounts, type ItemTab, type SeoItem } from '@/lib/seo-agent-contract';
import { expiryTone, formatHoursLeft, formatListTime, typeLabel } from '@/lib/seo/vi-format';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { EmptyState, ErrorCard, SeverityBadge, SkeletonRows, StatusChip, WorkflowBadge } from '@/components/seo-agent/bits';
import { ExportDialog } from '@/components/seo-agent/ExportDialog';
import { seoAgentListFilters } from '@/lib/seo-uat-batch1';
import { searchSeoCustomers } from '@/lib/seo-agent-api';
import {
  seoAgentCustomerHref,
  seoAgentCustomerPrimary,
  seoAgentCustomerSecondary,
  seoAgentSiteOptionLabel,
} from '@/lib/seo-agent-customer';
import { normalizeAlertTitleQuery, seoScopedHref } from '@/lib/seo-uat-batch3';
import { displaySeoAlertTitle } from '@/lib/seo-uat-batch5';

const TABS: Array<{ id: ItemTab; label: string; hot?: boolean }> = [
  { id: 'pending', label: 'Chờ duyệt', hot: true },
  { id: 'alerts', label: 'Cảnh báo', hot: true },
  { id: 'reports', label: 'Báo cáo' },
  { id: 'done', label: 'Đã xử lý' },
];

const TYPE_BITS: Record<string, string> = {
  content_brief: 'brief',
  schema_jsonld: 'schema',
  content_draft: 'bản nháp',
  internal_links: 'link',
  technical_fix: 'kỹ thuật',
  onpage: 'on-page',
  keyword_cluster: 'cụm từ khoá',
  report: 'báo cáo',
  alert: 'cảnh báo',
};

const PAGE = 25;

function byTypeLine(counts: ItemCounts | null): string {
  if (!counts) return '';
  return Object.entries(counts.pending.by_type)
    .filter(([, count]) => (count ?? 0) > 0)
    .map(([type, count]) => `${count} ${TYPE_BITS[type] ?? typeLabel(type).toLowerCase()}`)
    .join(' · ');
}

function ListInner() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const params = useSearchParams();
  const router = useRouter();
  const { scope, setScope } = useSeoScope();
  const tab = (params.get('tab') as ItemTab) || 'pending';
  const offset = Number(params.get('offset') || '0') || 0;
  const [rows, setRows] = useState<SeoItem[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<ItemCounts | null>(null);
  const [countsMissing, setCountsMissing] = useState('');
  const [sites, setSites] = useState<Array<{ id: string; domain: string; customer_id?: string | null; customer_name?: string | null }>>([]);
  const [customers, setCustomers] = useState<Array<{ id: string; name: string; code?: string | null }>>([]);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [qInput, setQInput] = useState(params.get('q') ?? '');
  const approver = isSeoApprover(user);

  const filters = {
    tab,
    site_id: params.get('site_id') ?? '',
    proposal_type: params.get('proposal_type') ?? '',
    severity_group: params.get('severity_group') ?? '',
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    q: params.get('q') ?? '',
    ...seoAgentListFilters({ customerId: scope.customerId, projectId: scope.projectId }),
    sort: 'created_desc',
    limit: PAGE,
    offset,
  };

  const replace = (patch: Record<string, string>) => {
    const query = new URLSearchParams(params.toString());
    Object.entries(patch).forEach(([key, value]) => {
      if (value) query.set(key, value);
      else query.delete(key);
    });
    if (!('offset' in patch)) query.delete('offset');
    const search = query.toString();
    router.replace(search ? `?${search}` : '?', { scroll: false });
  };

  const load = () => {
    if (!token) return;
    setPending(true);
    setMessage('');
    void loadSeoItems(token, filters)
      .then((out) => { setRows(out.rows); setTotal(out.meta.total); })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'))
      .finally(() => setPending(false));
    void loadItemCounts(token, filters).then((out) => {
      if (isUnavailable(out)) { setCounts(null); setCountsMissing(out.message); return; }
      setCounts(out);
      setCountsMissing('');
    }).catch(() => setCountsMissing('Không tải được số liệu.'));
    void Promise.all([
      seoFetch<{ data: Array<{ id: string; domain: string; customer_id?: string | null; customer_name?: string | null }> }>(token, '/api/v1/seo-agent/sites').catch(() => ({ data: [] })),
      searchSeoCustomers(token, '').catch(() => ({ data: [] })),
    ]).then(([siteOut, customerOut]) => {
      const siteRows = siteOut.data ?? [];
      setSites(siteRows);
      const merged = new Map<string, { id: string; name: string; code?: string | null }>();
      (customerOut.data ?? []).forEach((row) => merged.set(row.id, row));
      siteRows.forEach((site) => {
        const id = String(site.customer_id ?? '').trim();
        if (!id || merged.has(id)) return;
        merged.set(id, { id, name: String(site.customer_name ?? '').trim() || `Khách #${id}`, code: null });
      });
      setCustomers([...merged.values()]);
    });
  };

  useEffect(() => { load(); }, [token, params.toString()]);

  const fromRow = total === 0 ? 0 : offset + 1;
  const toRow = Math.min(offset + rows.length, total);
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const pageIndex = Math.floor(offset / PAGE);
  const typeLine = byTypeLine(counts);

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      title="SEO Agent"
      hideToolbar
      breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent' }]}
      breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}
    >
      <div className="seo-agent-page listpage" data-sa="screen-01">
        <div className="sa-head">
          <div>
            <h1 data-sa="title">SEO Agent</h1>
            <p className="sub" data-sa="subtitle">Kênh tiếp nhận đề xuất, cảnh báo và báo cáo từ AI Agent SEO/GEO. Chỉ CEO / MKL / Account Manager được duyệt.</p>
          </div>
          <div className="sa-actions">
            <Link className="btn sm" href={seoScopedHref('/seo/agent/onboarding', params.toString())}>＋ Khởi tạo triển khai</Link>
            <button type="button" className="btn btn-secondary sm" data-sa="export" onClick={() => setExportOpen(true)}>⇩ Xuất Excel</button>
            <Link className="btn btn-secondary sm" href={seoScopedHref('/seo/agent/reports', params.toString())}>Báo cáo tuần</Link>
            <Link className="btn btn-secondary sm" href={seoScopedHref('/seo/agent/reports/monthly', params.toString())}>Báo cáo tháng</Link>
          </div>
        </div>
        {loading || pending ? <SkeletonRows /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {message ? <ErrorCard message={message} onRetry={load} /> : null}
        {!pending && countsMissing && !counts ? <p className="hint">{countsMissing}</p> : null}
        <div className="stats" data-sa="stats">
          <div className="stat" style={{ borderTopColor: 'var(--gold)' }} data-sa="stat"><div className="v" data-sa="stat-value">{counts ? counts.pending.total : '—'}</div><div><div className="l" data-sa="stat-label">Chờ duyệt</div>{typeLine ? <div className="h" data-sa="stat-hint">{typeLine}</div> : null}</div></div>
          <div className="stat" style={{ borderTopColor: 'var(--warm)' }}><div className="v" style={{ color: '#c2410c' }}>{counts ? counts.expiring_soon.count : '—'}</div><div><div className="l">Sắp hết hạn &lt; 12 giờ</div>{counts?.expiring_soon.ttl_hours ? <div className="h">Hết hạn sau {counts.expiring_soon.ttl_hours} giờ nếu chưa xử lý</div> : null}</div></div>
          <div className="stat" style={{ borderTopColor: 'var(--hot)' }}><div className="v" style={{ color: '#be123c' }}>{counts ? counts.critical_7d.count : '—'}</div><div><div className="l">Cảnh báo critical 7 ngày</div>{counts ? <div className="h">+ {counts.critical_7d.warning_count} cảnh báo mức cảnh báo</div> : null}</div></div>
          <div className="stat" style={{ borderTopColor: 'var(--won)' }}><div className="v" style={{ color: '#047857' }}>{counts ? counts.decided_month.approved : '—'}</div><div><div className="l">Đã duyệt tháng này</div>{counts ? <div className="h">{counts.decided_month.rejected} từ chối · {counts.decided_month.expired} hết hạn</div> : null}</div></div>
        </div>
        <div className="toolbar">
          <div className="rn-tabs" role="tablist">
            {TABS.map((item) => {
              const count = counts?.tabs[item.id];
              const active = tab === item.id;
              return (
                <button key={item.id} type="button" role="tab" aria-selected={active} className={`rn-tabs__tab${active ? ' rn-tabs__tab--active' : ''}`} data-sa="tab" onClick={() => replace({ tab: item.id })}>
                  {item.label}
                  {item.id !== 'done' && count != null ? <span className={`tabcount${item.hot && active ? '' : ' soft'}`} data-sa="tabcount">{count}</span> : null}
                </button>
              );
            })}
          </div>
          <div className="filters" data-sa="filters">
            <span className="lbl">Lọc:</span>
            <select
              aria-label="Khách hàng"
              value={scope.customerId}
              onChange={(event) => {
                const customerId = event.target.value;
                const hit = customers.find((row) => row.id === customerId);
                setScope({
                  customerId,
                  customerName: hit?.name ?? '',
                  customerCode: hit?.code ?? null,
                  projectId: '',
                  projectName: '',
                });
              }}
            >
              <option value="">Khách hàng: Tất cả</option>
              {scope.customerId && !customers.some((row) => row.id === scope.customerId) ? (
                <option value={scope.customerId}>{scope.customerName || `Khách #${scope.customerId}`} (#{scope.customerId})</option>
              ) : null}
              {customers.map((customer) => (
                <option key={customer.id} value={customer.id}>{customer.name} (#{customer.id})</option>
              ))}
            </select>
            <select aria-label="Site" value={filters.site_id} onChange={(event) => replace({ site_id: event.target.value })}>
              <option value="">Site: Tất cả</option>
              {sites.map((site) => <option key={site.id} value={site.id}>{seoAgentSiteOptionLabel(site)}</option>)}
            </select>
            <select aria-label="Loại" value={filters.proposal_type} onChange={(event) => replace({ proposal_type: event.target.value })}>
              <option value="">Loại: Tất cả</option>
              {Object.entries(TYPE_BITS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <select aria-label="Mức độ" value={filters.severity_group} onChange={(event) => replace({ severity_group: event.target.value })}>
              <option value="">Mức độ: Tất cả</option>
              <option value="critical">Nghiêm trọng</option>
              <option value="warning">Cảnh báo</option>
              <option value="info">Thông tin</option>
            </select>
            <input aria-label="Từ ngày" type="date" value={filters.from} onChange={(event) => replace({ from: event.target.value })} />
            <input aria-label="Đến ngày" type="date" value={filters.to} onChange={(event) => replace({ to: event.target.value })} />
            <input aria-label="Tìm cảnh báo theo tiêu đề" placeholder="Tìm tiêu đề cảnh báo" value={qInput} onChange={(event) => {
              const value = event.target.value;
              setQInput(value);
              window.clearTimeout((window as unknown as { seoQ?: number }).seoQ);
              (window as unknown as { seoQ?: number }).seoQ = window.setTimeout(() => replace({ q: normalizeAlertTitleQuery(value) }), 300);
            }} />
          </div>
        </div>
        {!pending && rows.length === 0 ? <EmptyState>Chưa có đề xuất nào cho bộ lọc này.</EmptyState> : null}
        {rows.length ? (
          <div className="list-cards">
            {rows.map((row) => {
              const href = seoScopedHref(
                row.proposal_type === 'report' && row.payload.report_id
                  ? `/seo/agent/reports/${String(row.payload.report_id)}`
                  : `/seo/agent/items/${row.id}`,
                params.toString(),
              );
              return (
                <article key={row.id} className="list-card">
                  <SeverityBadge severity={row.severity} group={row.severity_group} />
                  <Link href={href}><b>{displaySeoAlertTitle(row.title)}</b></Link>
                  <span className="hint">
                    {seoAgentCustomerHref(row) ? (
                      <Link href={seoAgentCustomerHref(row) as string} onClick={(event) => event.stopPropagation()}>{seoAgentCustomerPrimary(row)}</Link>
                    ) : seoAgentCustomerPrimary(row)}
                    {seoAgentCustomerSecondary(row) ? ` · ${seoAgentCustomerSecondary(row)}` : ''}
                    {` · ${typeLabel(row.proposal_type)} · ${row.site?.domain || row.domain || '—'} · ${formatListTime(row.created_at)}`}
                  </span>
                  <StatusChip status={row.status} />
                </article>
              );
            })}
          </div>
        ) : null}
        {rows.length ? (
          <div className="card2 table-scroll list-table">
            <table className="sa-table" data-sa="table">
              <thead>
                <tr>
                  <th data-sa="th">Mức độ</th><th>Tiêu đề</th><th>Loại</th><th>Khách hàng</th><th>Site</th><th>Workflow</th><th>Tạo lúc</th><th>Hết hạn</th><th>Trạng thái</th><th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const href = seoScopedHref(
                    row.proposal_type === 'report' && row.payload.report_id
                      ? `/seo/agent/reports/${String(row.payload.report_id)}`
                      : `/seo/agent/items/${row.id}`,
                    params.toString(),
                  );
                  return (
                    <tr key={row.id} className="row-link" onClick={() => router.push(href)}>
                      <td data-sa="td"><SeverityBadge severity={row.severity} group={row.severity_group} /></td>
                      <td><div className="ttl"><Link href={href} onClick={(event) => event.stopPropagation()}>{displaySeoAlertTitle(row.title)}</Link></div>{row.external_ref ? <span className="ref">{row.external_ref}</span> : null}</td>
                      <td className="cat">{typeLabel(row.proposal_type)}</td>
                      <td className="customer">
                        {seoAgentCustomerHref(row) ? (
                          <Link href={seoAgentCustomerHref(row) as string} onClick={(event) => event.stopPropagation()}>{seoAgentCustomerPrimary(row)}</Link>
                        ) : <span>{seoAgentCustomerPrimary(row)}</span>}
                        {seoAgentCustomerSecondary(row) ? <small className="hint">{seoAgentCustomerSecondary(row)}</small> : null}
                      </td>
                      <td className="site">{row.site?.domain || row.domain || '—'}</td>
                      <td><WorkflowBadge code={row.workflow_code} /></td>
                      <td>{formatListTime(row.created_at)}</td>
                      <td>{row.kind === 'alert' || !row.expires_at ? '—' : <span className={`cd ${expiryTone(row.expires_at)}`}>{formatHoursLeft(row.expires_at)}</span>}</td>
                      <td><StatusChip status={row.status} /></td>
                      <td><Link className="btn btn-secondary sm" href={href} onClick={(event) => event.stopPropagation()}>Xem</Link></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="pager">
              <span>Hiển thị {fromRow}–{toRow} / {total} · giờ UTC+7</span>
              <span className="pager-btns">
                <button type="button" className="btn btn-secondary sm" disabled={pageIndex === 0} onClick={() => replace({ offset: String(Math.max(0, offset - PAGE)) })}>Trước</button>
                {Array.from({ length: pages }, (_, index) => (
                  <button key={index} type="button" className={`btn sm${index === pageIndex ? '' : ' btn-secondary'}`} onClick={() => replace({ offset: String(index * PAGE) })}>{index + 1}</button>
                )).slice(0, 8)}
                <button type="button" className="btn btn-secondary sm" disabled={pageIndex + 1 >= pages} onClick={() => replace({ offset: String(offset + PAGE) })}>Sau</button>
              </span>
            </div>
          </div>
        ) : null}
        <div style={{ marginTop: '0.7rem' }}>
          <div className="note-safe"><span>ℹ</span><span>Duyệt trong CRM chỉ ghi nhận quyết định, <b>không tự sửa website</b>. Việc triển khai vẫn qua Cursor theo quy trình deploy và cần “OK deploy”. {approver ? '' : 'Chỉ CEO / MKL / Account Manager được duyệt.'}</span></div>
        </div>
        {token ? <ExportDialog token={token} open={exportOpen} onClose={() => setExportOpen(false)} initialCustomerId={scope.customerId} siteId={filters.site_id} /> : null}
      </div>
    </SeoPageShell>
  );
}

export default function SeoAgentListPage() {
  return <Suspense fallback={<p className="hint">Đang tải…</p>}><ListInner /></Suspense>;
}
