'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { ApiError } from '@/lib/api';
import { canViewSeoHub, isSeoApprover } from '@/lib/seo/caps';
import { loadWeeklyReports } from '@/lib/seo-agent-adapter';
import { generateWeeklyReport } from '@/lib/seo-agent-api';
import type { ReportSummary } from '@/lib/seo-agent-contract';
import { formatDetailTime, statusLabel } from '@/lib/seo/vi-format';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { seoScopedHref } from '@/lib/seo-uat-batch3';
import { EmptyState, ErrorCard, SkeletonRows, StatusChip } from '@/components/seo-agent/bits';

function ReportsInner() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope, search } = useSeoScope();
  const [rows, setRows] = useState<ReportSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [missing, setMissing] = useState('');
  const [week, setWeek] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [generateOff, setGenerateOff] = useState(false);
  const approver = isSeoApprover(user);

  const load = () => {
    if (!token) return;
    void loadWeeklyReports(token, { week: week || undefined, customer_id: scope.customerId || undefined, project_id: scope.projectId || undefined, limit: 25, offset: 0 })
      .then((out) => { setRows(out.rows); setTotal(out.total ?? out.rows.length); setMissing(out.unavailable ?? ''); })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được báo cáo.'));
  };
  useEffect(() => { load(); }, [token, week, scope.customerId, scope.projectId]);

  const create = async () => {
    if (!token || !scope.customerId) { setMessage('Chọn khách hàng trước khi tạo báo cáo.'); return; }
    setBusy(true);
    try {
      const out = await generateWeeklyReport(token, { customer_id: scope.customerId, project_ids: scope.projectId ? [scope.projectId] : undefined, week: week || undefined });
      window.location.href = `/seo/agent/reports/${out.data.id}`;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) setGenerateOff(true);
      setMessage(err instanceof Error ? err.message : 'Không tạo được báo cáo.');
    } finally { setBusy(false); }
  };

  return (
    <SeoPageShell user={user} onLogout={logout} title="Báo cáo tuần" showModuleNav={false} hideToolbar breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: 'Báo cáo' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}>
      <div className="seo-agent-page">
        <div className="sa-head">
          <div>
            <h1>Báo cáo tuần</h1>
            <p className="sub">Danh sách báo cáo WF08 theo khách hàng và dự án.</p>
          </div>
          <div className="sa-actions">
            <input className="fi" aria-label="Tuần ISO" placeholder="2026-W50" value={week} onChange={(event) => setWeek(event.target.value)} style={{ width: 140 }} />
            <button type="button" className="btn sm" disabled={!approver || busy || generateOff} title={generateOff ? 'Máy chủ chưa có chức năng tạo báo cáo.' : approver ? '' : 'Chỉ CEO / MKL / Account Manager được tạo báo cáo.'} onClick={() => void create()}>Tạo báo cáo tuần</button>
          </div>
        </div>
        {loading ? <SkeletonRows /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {message ? <ErrorCard message={message} onRetry={load} /> : null}
        {missing ? <EmptyState>{missing}</EmptyState> : null}
        {!missing && rows.length === 0 && !loading ? <EmptyState>Chưa có báo cáo tuần cho kỳ này.</EmptyState> : null}
        {rows.length ? (
          <div className="card2 table-scroll">
            <table className="sa-table">
              <thead><tr><th>Tuần</th><th>Phạm vi</th><th>Trạng thái</th><th>Tạo lúc</th><th></th></tr></thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.week?.iso || row.title}</td>
                    <td>{row.scope_label || '—'}</td>
                    <td><StatusChip status={row.status} /></td>
                    <td>{formatDetailTime(row.created_at)}</td>
                    <td><Link className="btn btn-secondary sm" href={seoScopedHref(`/seo/agent/reports/${row.id}`, search)}>Xem</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="pager"><span>Hiển thị {rows.length} / {total} · giờ UTC+7</span></div>
          </div>
        ) : null}
        <p className="sr-only">{statusLabel('pending')}</p>
      </div>
    </SeoPageShell>
  );
}

export default function SeoReportsPage() {
  return <Suspense fallback={<SkeletonRows />}><ReportsInner /></Suspense>;
}
