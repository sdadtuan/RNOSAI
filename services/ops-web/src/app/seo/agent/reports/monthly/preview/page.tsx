'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub, canWriteSeo } from '@/lib/seo/caps';
import { seoReportFullEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { downloadSeoFile, seoFetch } from '@/lib/seo-agent-api';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { ErrorCard, SkeletonRows } from '@/components/seo-agent/bits';
import { previousSeoReportPeriod } from '@/lib/seo/report-period';

interface PreviewItem {
  key: string;
  label: string;
  display: string;
  sourceScreen: string;
  sourceRoute: string;
  status: string;
}

interface PreviewChapter {
  id: string;
  title: string;
  status: string;
  items: PreviewItem[];
  notes: string[];
}

interface PreviewData {
  enabled: boolean;
  reason?: string | null;
  period?: string;
  dataChanged?: boolean;
  versions?: Array<{ version: number; status: string; createdAt: string }>;
  selected?: { version: number; status: string } | null;
  model?: { cover: { title: string; periodStart: string; periodEnd: string; sources: Array<{ screen: string; actualRange: string | null; status: string }> }; chapters: PreviewChapter[] };
  reconciliation?: Array<{ ruleCode: string; level: string; passed: boolean; message: string }>;
}

function canApprove(position: string | null | undefined): boolean {
  const code = (position ?? '').trim().toLowerCase().replace(/\s+/g, '');
  return code === 'ceo' || code.startsWith('ceo-') || code.startsWith('ceo_') || code === 'mkl';
}

function PreviewInner() {
  useSeoRuntimeFlags();
  const params = useSearchParams();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope } = useSeoScope();
  const period = params.get('month') || params.get('period') || previousSeoReportPeriod();
  const [version, setVersion] = useState(params.get('version') || '');
  const [data, setData] = useState<PreviewData | null>(null);
  const [problem, setProblem] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const flagOn = seoReportFullEnabled();

  const load = useCallback(() => {
    if (!token || !scope.customerId || !flagOn) return;
    const query = new URLSearchParams({ customer_id: scope.customerId, period });
    if (version) query.set('version', version);
    setProblem('');
    void seoFetch<{ data: PreviewData }>(token, `/api/v1/seo-agent/reports/full/preview?${query}`)
      .then((out) => setData(out.data))
      .catch((err: unknown) => setProblem(err instanceof Error ? err.message : 'Không tải được bản xem trước.'));
  }, [token, scope.customerId, period, version, flagOn]);

  useEffect(() => { load(); }, [load]);

  const act = async (path: string, body: Record<string, unknown>) => {
    if (!token) return;
    await seoFetch(token, path, { method: 'POST', body: JSON.stringify(body) });
    load();
  };

  return (
    <SeoPageShell user={user} onLogout={logout} title="Xem trước báo cáo tháng" breadcrumb={[{ label: 'SEO Agent', href: '/seo/agent' }, { label: 'Báo cáo tháng', href: '/seo/agent/reports/monthly' }, { label: 'Xem trước' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}>
      <div className="seo-agent-page" data-sa="screen-monthly-preview">
        <p><Link href="/seo/agent/reports/monthly">Về báo cáo tháng</Link></p>
        {!flagOn ? <p>Báo cáo đầy đủ đang tắt.</p> : null}
        {loading ? <SkeletonRows count={3} /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {problem ? <ErrorCard message={problem} onRetry={load} /> : null}
        {flagOn && data?.reason ? <p>{data.reason}</p> : null}
        {data?.dataChanged ? <p>Dữ liệu đã thay đổi. Hãy chốt lại số liệu.</p> : null}
        {data?.versions?.length ? (
          <label>
            Phiên bản
            <select value={version || String(data.selected?.version ?? '')} onChange={(event) => setVersion(event.target.value)}>
              {data.versions.map((row) => <option key={row.version} value={row.version}>v{row.version} · {row.status}</option>)}
            </select>
          </label>
        ) : null}
        {canWriteSeo(user) && data?.selected ? (
          <p className="sa-actions">
            <button type="button" onClick={() => void act('/api/v1/seo-agent/reports/full/snapshots', { customer_id: scope.customerId, period })}>Chốt lại số liệu</button>
            <button type="button" onClick={() => void act(`/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/submit`, { customer_id: scope.customerId, period })}>Trình duyệt</button>
          </p>
        ) : null}
        {canWriteSeo(user) && !data?.selected ? (
          <button type="button" onClick={() => void act('/api/v1/seo-agent/reports/full/snapshots', { customer_id: scope.customerId, period })}>Chốt số liệu</button>
        ) : null}
        {canApprove(user?.position_code) && data?.selected ? (
          <p className="sa-actions">
            <button type="button" onClick={() => void act(`/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/approve`, { customer_id: scope.customerId, period })}>Duyệt</button>
            <label>
              Lý do từ chối
              <input value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} />
            </label>
            <button type="button" onClick={() => void act(`/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/reject`, { customer_id: scope.customerId, period, reason: rejectReason })}>Từ chối</button>
            <button type="button" onClick={() => void act(`/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/withdraw`, { customer_id: scope.customerId, period, reason: 'Rút duyệt trên MH02' })}>Rút duyệt</button>
          </p>
        ) : null}
        {data?.selected && token ? (
          <p className="sa-actions">
            <button type="button" onClick={() => void downloadSeoFile(token, `/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/export.pdf?customer_id=${scope.customerId}&period=${period}`, `bao-cao-nhap-${period}.pdf`)}>PDF nháp</button>
            <button type="button" onClick={() => void downloadSeoFile(token, `/api/v1/seo-agent/reports/full/snapshots/${data.selected?.version}/export.pdf?customer_id=${scope.customerId}&period=${period}&official=1`, `bao-cao-${period}.pdf`)}>PDF chính thức</button>
          </p>
        ) : null}
        {data?.model ? (
          <>
            <h1>{data.model.cover.title}</h1>
            <p>Kỳ {data.model.cover.periodStart} – {data.model.cover.periodEnd}</p>
            <h2>Kỳ dữ liệu thực tế</h2>
            <ul>{data.model.cover.sources.map((source) => <li key={source.screen + source.status}>{source.screen}: {source.actualRange || 'Chưa có dữ liệu'} · {source.status}</li>)}</ul>
            {data.model.chapters.map((chapter) => (
              <section key={chapter.id}>
                <h2>{chapter.id}. {chapter.title} · {chapter.status}</h2>
                <ul>
                  {chapter.items.map((item) => (
                    <li key={item.key}>
                      {item.label}: {item.display}
                      {item.sourceRoute ? <> · <Link href={`${item.sourceRoute}${item.sourceRoute.includes('?') ? '&' : '?'}customer_id=${scope.customerId}&period=${period}&month=${period}`}>Mở {item.sourceScreen}</Link></> : null}
                    </li>
                  ))}
                </ul>
                {chapter.notes.map((note) => <p key={note}>{note}</p>)}
              </section>
            ))}
          </>
        ) : null}
        {data?.reconciliation ? (
          <section>
            <h2>Đối soát</h2>
            <ul>
              {data.reconciliation.map((row) => (
                <li key={row.ruleCode}>{row.ruleCode} · {row.level} · {row.passed ? 'đạt' : 'không đạt'} · {row.message}</li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </SeoPageShell>
  );
}

export default function MonthlyPreviewPage() {
  return (
    <Suspense fallback={<p>Đang tải xem trước…</p>}>
      <PreviewInner />
    </Suspense>
  );
}
