'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { ApiError } from '@/lib/api';
import { canConfigureSeoSettings, canViewSeoHub } from '@/lib/seo/caps';
import { seoReportFullEnabled, seoReportManualInputsEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { ManualInputsTab } from '@/components/seo-report/ManualInputsTab';
import {
  downloadMonthlyReport,
  fetchMonthlyReportStatus,
  generateMonthlyNarrative,
  type MonthlyNarrativeResult,
  type MonthlyReportStatus,
} from '@/lib/seo-agent-api';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { seoScopedHref } from '@/lib/seo-uat-batch3';
import { EmptyState, ErrorCard, SkeletonRows } from '@/components/seo-agent/bits';

function previousMonthValue(): string {
  const now = new Date(Date.now() + 7 * 3600_000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function dmy(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

const NARRATIVE_STATE: Record<string, string> = {
  none: 'Chưa có nhận xét',
  pending: 'Đang chờ CEO / MKL / Account Manager duyệt',
  approved: 'Đã duyệt',
  rejected: 'Đã bị từ chối',
  expired: 'Đã hết hạn',
};

function narrativeMessage(result: MonthlyNarrativeResult): string {
  switch (result.status) {
    case 'created': return `Đã tạo bản nháp v${result.version}, đang chờ duyệt.`;
    case 'pending_exists': return `Đã có bản nháp v${result.version} đang chờ duyệt. Hãy duyệt hoặc từ chối bản đó trước.`;
    case 'waiting_budget': return 'Chưa có hạn mức chi phí AI (openai) cho khách này nên chưa gọi AI. CEO/MKL cần đặt hạn mức trước.';
    case 'provider_not_configured': return 'Chưa cấu hình khoá OpenAI trên máy chủ nên chưa soạn được nhận xét.';
    case 'no_data': return 'Tháng này chưa có số liệu nào để soạn nhận xét.';
    default: return `Không soạn được nhận xét: ${result.error}`;
  }
}

function MonthlyInner() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const params = useSearchParams();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope } = useSeoScope();
  const month = params.get('month') || previousMonthValue();
  const [status, setStatus] = useState<MonthlyReportStatus | null>(null);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState('');
  const canConfigure = canConfigureSeoSettings(user);
  const inputsOn = seoReportManualInputsEnabled();
  const previewOn = seoReportFullEnabled();
  const inputsTab = inputsOn && params.get('tab') === 'inputs';

  const setMonth = (value: string) => {
    const query = new URLSearchParams(params.toString());
    query.set('month', value);
    router.replace(`?${query.toString()}`, { scroll: false });
  };

  const load = useCallback(() => {
    if (!token || !scope.customerId || !/^\d{4}-\d{2}$/.test(month)) { setStatus(null); return; }
    setProblem('');
    void fetchMonthlyReportStatus(token, scope.customerId, month)
      .then((out) => setStatus(out.data))
      .catch((err: unknown) => { setStatus(null); setProblem(err instanceof Error ? err.message : 'Không tải được báo cáo tháng.'); });
  }, [token, scope.customerId, month]);
  useEffect(() => { load(); }, [load]);

  const download = async (kind: 'xlsx' | 'pdf') => {
    if (!token || !scope.customerId) return;
    setBusy(kind);
    setMessage('');
    try {
      await downloadMonthlyReport(token, scope.customerId, month, kind);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setMessage(err.message || 'PDF cho khách chỉ xuất được khi nhận xét đã được duyệt và khớp số liệu hiện tại.');
      } else {
        setMessage(err instanceof Error ? err.message : 'Không tải được file.');
      }
    } finally { setBusy(''); }
  };

  const generate = async () => {
    if (!token || !scope.customerId) return;
    setBusy('narrative');
    setMessage('');
    try {
      const out = await generateMonthlyNarrative(token, scope.customerId, month);
      setMessage(narrativeMessage(out.data));
      load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Không tạo được nhận xét.');
    } finally { setBusy(''); }
  };

  const narrative = status?.narrative;
  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      title="Báo cáo tháng"
      hideToolbar
      breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: 'Báo cáo tháng' }]}
      breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}
    >
      <div className="seo-agent-page" data-sa="screen-monthly">
        <div className="sa-head">
          <div>
            <h1 data-sa="title">Báo cáo SEO tháng</h1>
            <p className="sub" data-sa="subtitle">Excel nội bộ luôn xuất được. PDF cho khách chỉ xuất khi nhận xét đã được CEO / MKL / Account Manager duyệt và khớp số liệu hiện tại.</p>
          </div>
          <div className="sa-actions">
            {previewOn ? <Link className="btn btn-secondary sm" href={`/seo/agent/reports/monthly/preview?${params.toString()}`}>Xem trước</Link> : null}
            <Link className="btn btn-secondary sm" href={seoScopedHref('/seo/agent/reports', params.toString())}>Báo cáo tuần</Link>
          </div>
        </div>
        {loading ? <SkeletonRows count={3} /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {inputsOn ? (
          <p className="sa-actions" data-sa="monthly-tabs">
            <Link className="btn btn-secondary sm" href={`?${(() => { const query = new URLSearchParams(params.toString()); query.delete('tab'); return query.toString(); })()}`}>Báo cáo</Link>
            <Link className="btn btn-secondary sm" href={`?${(() => { const query = new URLSearchParams(params.toString()); query.set('tab', 'inputs'); return query.toString(); })()}`}>Dữ liệu nhập tay</Link>
          </p>
        ) : null}
        {inputsTab ? (
          token ? <ManualInputsTab token={token} user={user} customerId={scope.customerId} period={month} /> : null
        ) : !scope.customerId ? <EmptyState>Chọn khách hàng ở thanh phía trên để xem báo cáo tháng.</EmptyState> : (
          <div className="card2">
            <div className="ch">
              <h3>{status?.customer.name || scope.customerName || 'Khách hàng'}</h3>
              <label className="hint">Tháng <input type="month" className="input" value={month} onChange={(event) => event.target.value && setMonth(event.target.value)} /></label>
            </div>
            <div className="cb">
              {problem ? <ErrorCard message={problem} onRetry={load} /> : null}
              {!status && !problem ? <SkeletonRows count={3} /> : null}
              {status ? (
                <>
                  {!status.has_data ? <p className="hint">Tháng {month} chưa có số liệu nào của khách này. Các mục trong file sẽ ghi “Chưa có dữ liệu”.</p> : null}
                  <dl className="kv">
                    <dt>Nhận xét AI</dt>
                    <dd>
                      {NARRATIVE_STATE[narrative?.state ?? 'none']}{narrative?.version ? ` · v${narrative.version}` : ''}
                      {narrative?.item_id ? <> · <Link href={`/seo/agent/items/${narrative.item_id}`}>Mở nhận xét</Link></> : null}
                    </dd>
                    {narrative?.state === 'approved' && !narrative.valid_for_current_data ? (
                      <><dt>Lưu ý</dt><dd>Số liệu đã thay đổi sau khi duyệt, cần tạo và duyệt lại nhận xét trước khi xuất PDF.</dd></>
                    ) : null}
                    {narrative && narrative.unverified_numbers.length > 0 ? (
                      <><dt>Số chưa đối chiếu</dt><dd>{narrative.unverified_numbers.join(', ')}</dd></>
                    ) : null}
                    <dt>Cửa sổ Search Console</dt>
                    <dd>{status.gsc_windows.length ? status.gsc_windows.map((w) => `${dmy(w.start)}–${dmy(w.end)}`).join('; ') : 'Chưa có dữ liệu'}</dd>
                    <dt>PDF cho khách</dt>
                    <dd>{status.pdf_ready ? 'Sẵn sàng xuất' : 'Chưa xuất được (chờ nhận xét được duyệt)'}</dd>
                  </dl>
                  <p style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <button type="button" className="btn sm" disabled={busy !== ''} onClick={() => void download('xlsx')}>{busy === 'xlsx' ? 'Đang xuất…' : '⇩ Excel nội bộ'}</button>
                    <button type="button" className="btn sm" disabled={busy !== '' || !status.pdf_ready} title={status.pdf_ready ? undefined : 'Cần nhận xét đã duyệt và khớp số liệu'} onClick={() => void download('pdf')}>{busy === 'pdf' ? 'Đang xuất…' : '⇩ PDF cho khách'}</button>
                    {canConfigure && status.has_data && narrative?.state !== 'pending' ? (
                      <button type="button" className="btn btn-secondary sm" disabled={busy !== ''} onClick={() => void generate()}>{busy === 'narrative' ? 'Đang soạn…' : 'Tạo nhận xét AI'}</button>
                    ) : null}
                  </p>
                </>
              ) : null}
              {message ? <p className="hint" role="status">{message}</p> : null}
            </div>
          </div>
        )}
      </div>
    </SeoPageShell>
  );
}

export default function SeoMonthlyReportPage() {
  return <Suspense fallback={<SkeletonRows />}><MonthlyInner /></Suspense>;
}
