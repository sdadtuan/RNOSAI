'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub, isSeoApprover } from '@/lib/seo/caps';
import { isUnavailable, type WeeklyReport } from '@/lib/seo-agent-contract';
import { loadWeeklyReport, reportProjectLabel } from '@/lib/seo-agent-adapter';
import { decideSeoAgentItem, downloadSeoFile } from '@/lib/seo-agent-api';
import { formatDay, formatPercent, formatViNumber, statusLabel } from '@/lib/seo/vi-format';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { seoScopedHref } from '@/lib/seo-uat-batch3';
import { ClicksChart, RankChart } from '@/components/seo-agent/Charts';
import { EmptyState, ErrorCard, NoteSafe, SeverityBadge, SkeletonRows, StatusChip } from '@/components/seo-agent/bits';
import { ApiError } from '@/lib/api';

function deltaNode(text: string, direction: 'up' | 'down' | 'flat') {
  if (!text) return null;
  return <div className={`delta ${direction === 'flat' ? '' : direction}`}>{text}</div>;
}

function pctDelta(kpi: { delta_pct?: number | null } | undefined, suffix = 'so với tuần trước'): { text: string; direction: 'up' | 'down' | 'flat' } {
  if (kpi?.delta_pct == null) return { text: '', direction: 'flat' };
  const direction = kpi.delta_pct > 0 ? 'up' : kpi.delta_pct < 0 ? 'down' : 'flat';
  const arrow = direction === 'down' ? '▼' : '▲';
  return { text: `${arrow} ${formatViNumber(Math.abs(kpi.delta_pct), 1)}% ${suffix}`, direction };
}

function ReportInner() {
  const params = useParams<{ id: string }>();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope, search } = useSeoScope();
  const [report, setReport] = useState<WeeklyReport | null>(null);
  const [missing, setMissing] = useState('');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState('');
  const [savedNote, setSavedNote] = useState('');
  const [busy, setBusy] = useState(false);
  const approver = isSeoApprover(user);

  const reload = () => {
    if (!token || !params.id) return Promise.resolve();
    return loadWeeklyReport(token, params.id).then((out) => {
      if (isUnavailable(out)) { setMissing(out.message); setReport(null); return; }
      setMissing('');
      setReport(out);
    }).catch((err: unknown) => setMissing(err instanceof Error ? err.message : 'Không tải được báo cáo.'));
  };

  useEffect(() => { void reload(); }, [token, params.id]);

  const shiftWeek = (dir: number) => {
    if (!report?.week.iso) return;
    const match = /^(\d{4})-W(\d{2})$/.exec(report.week.iso);
    if (!match) return;
    const date = new Date(Date.UTC(Number(match[1]), 0, 1 + (Number(match[2]) - 1) * 7 + dir * 7));
    const week = Math.ceil((((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000) + 1) / 7);
    window.location.href = `/seo/agent/reports?week=${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
  };

  const decide = async (action: 'approve' | 'reject') => {
    if (!token || !report?.item_id) { setFormError('Báo cáo chưa gắn đề xuất để duyệt.'); return; }
    if (action === 'reject' && !note.trim()) { setFormError('Từ chối sẽ không lưu được nếu chưa có ghi chú.'); return; }
    setBusy(true);
    try {
      await decideSeoAgentItem(token, report.item_id, action, { note: note.trim() || undefined });
      const next = action === 'approve' ? 'approved' : 'rejected';
      const pdfPath = `/api/v1/seo-agent/reports/${report.id}/pdf`;
      const pptxPath = `/api/v1/seo-agent/reports/${report.id}/pptx`;
      setReport({
        ...report,
        status: next,
        ...(next === 'approved' ? { pdf_url: report.pdf_url ?? pdfPath, pptx_url: report.pptx_url ?? pptxPath } : {}),
      });
      setFormError('');
      try {
        const out = await loadWeeklyReport(token, params.id);
        if (isUnavailable(out)) setSavedNote('Đã lưu quyết định. Chưa tải lại được báo cáo.');
        else { setReport(out); setSavedNote(''); }
      } catch {
        setSavedNote('Đã lưu quyết định. Tải lại trang để tải PDF.');
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code || err.message : '';
      setFormError(code.includes('reject_note_required') ? 'Từ chối sẽ không lưu được nếu chưa có ghi chú.' : (err instanceof Error ? err.message : 'Không lưu được.'));
    } finally { setBusy(false); }
  };

  const kpis = report?.kpis;
  const clicks = pctDelta(kpis?.clicks);
  const impressions = pctDelta(kpis?.impressions, '');
  const ctr = kpis?.ctr?.delta_pp == null ? { text: '', direction: 'flat' as const } : { text: `${kpis.ctr.delta_pp < 0 ? '▼' : '▲'} ${formatViNumber(Math.abs(kpis.ctr.delta_pp), 1)} điểm %`, direction: (kpis.ctr.delta_pp < 0 ? 'down' : 'up') as 'up' | 'down' };
  const position = kpis?.avg_position?.delta == null ? { text: '', direction: 'flat' as const } : {
    text: kpis.avg_position.delta < 0 ? `▲ tốt hơn ${formatViNumber(Math.abs(kpis.avg_position.delta), 1)}` : `▼ kém hơn ${formatViNumber(Math.abs(kpis.avg_position.delta), 1)}`,
    direction: (kpis.avg_position.delta < 0 ? 'up' : 'down') as 'up' | 'down',
  };
  const sov = kpis?.geo_sov?.delta_pp == null ? { text: '', direction: 'flat' as const } : { text: `${kpis.geo_sov.delta_pp < 0 ? '▼' : '▲'} ${formatViNumber(Math.abs(kpis.geo_sov.delta_pp), 0)} điểm %`, direction: (kpis.geo_sov.delta_pp < 0 ? 'down' : 'up') as 'up' | 'down' };
  const domains = report ? reportProjectLabel(report) : '';
  const weekLabel = report?.week.iso?.replace(/^(\d{4})-W(\d+)/, (_, year, week) => `tuần ${Number(week)}/${year}`) ?? '';

  return (
    <SeoPageShell user={user} onLogout={logout} title={report?.title || 'Báo cáo tuần'} showModuleNav={false} hideToolbar breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: 'Báo cáo', href: '/seo/agent/reports' }, { label: report?.title || 'Báo cáo tuần' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}>
      <div className="seo-agent-page" data-sa="screen-05">
        {loading || (token && !report && !missing) ? <SkeletonRows count={3} /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {missing ? <EmptyState>{missing}</EmptyState> : null}
        {report ? (
          <>
            <div className="sa-head">
              <div>
                <h1 data-sa="title">{report.title || `Báo cáo ${weekLabel}`}</h1>
                <p className="sub">Báo cáo · Báo cáo tuần · {domains || '—'} · <span className="wf">WF08</span> · {formatDay(report.week.from)} – {formatDay(report.week.to)} · <StatusChip status={report.status === 'pending_approval' ? 'pending' : report.status} /></p>
              </div>
              <div className="sa-actions">
                <button type="button" className="btn btn-secondary sm" aria-label="Tuần trước" onClick={() => shiftWeek(-1)}>←</button>
                <span className="fi ro" style={{ width: 'auto' }}>{report.week.iso || 'Tuần'}</span>
                <button type="button" className="btn btn-secondary sm" aria-label="Tuần sau" onClick={() => shiftWeek(1)}>→</button>
                <Link className="btn btn-secondary sm" href={seoScopedHref('/seo/agent/reports', search)}>← Danh sách</Link>
              </div>
            </div>
            {report.legacy_note ? <p className="hint">{report.legacy_note}</p> : null}
            <div className="kpi6">
              <div className="stat" style={{ borderTopColor: 'var(--sky)' }}><div className="l">Lượt click</div><div className="v">{kpis?.clicks?.value == null ? '—' : formatViNumber(kpis.clicks.value)}</div>{kpis?.clicks?.value == null ? <div className="hint">Chưa có dữ liệu GSC cho kỳ này.</div> : deltaNode(clicks.text, clicks.direction)}</div>
              <div className="stat" style={{ borderTopColor: 'var(--cold)' }}><div className="l">Lượt hiển thị</div><div className="v">{kpis?.impressions?.value == null ? '—' : formatViNumber(kpis.impressions.value)}</div>{deltaNode(impressions.text, impressions.direction)}</div>
              <div className="stat" style={{ borderTopColor: 'var(--iris)' }}><div className="l">CTR</div><div className="v">{kpis?.ctr?.value == null ? '—' : formatPercent(kpis.ctr.value <= 1 ? kpis.ctr.value * 100 : kpis.ctr.value, 1)}</div>{deltaNode(ctr.text, ctr.direction)}</div>
              <div className="stat" style={{ borderTopColor: 'var(--won)' }}><div className="l">Vị trí trung bình</div><div className="v">{kpis?.avg_position?.value == null ? '—' : formatViNumber(kpis.avg_position.value, 1)}</div>{deltaNode(position.text, position.direction)}</div>
              <div className="stat" style={{ borderTopColor: 'var(--warm)' }}><div className="l">GEO share of voice</div><div className="v">{kpis?.geo_sov?.value_pct == null ? '—' : `${formatViNumber(kpis.geo_sov.value_pct, 0)}%`}</div>{kpis?.geo_sov ? deltaNode(sov.text, sov.direction) : <div className="hint">Chưa có dữ liệu GEO cho kỳ này.</div>}</div>
              <div className="stat" style={{ borderTopColor: 'var(--gold)' }}><div className="l">Đề xuất đã duyệt</div><div className="v">{kpis?.proposals ? kpis.proposals.approved : '—'}</div>{kpis?.proposals ? <div className="delta">/ {kpis.proposals.total} đề xuất trong tuần</div> : null}</div>
            </div>
            <div className="two">
              <div className="card2"><div className="ch"><h3>Lượt click 8 tuần gần nhất</h3></div><div className="cb">{report.series?.clicks_8w?.length ? <ClicksChart points={report.series.clicks_8w} /> : <p className="hint">Chưa có dữ liệu GSC cho kỳ này.</p>}</div></div>
              <div className="card2"><div className="ch"><h3>Phân bố thứ hạng từ khoá theo dõi</h3></div><div className="cb">{report.series?.rank_distribution ? <RankChart buckets={report.series.rank_distribution} source={report.series.rank_distribution.source} /> : <p className="hint">Chưa có dữ liệu thứ hạng cho kỳ này.</p>}</div></div>
            </div>
            <div className="two" style={{ marginTop: '0.8rem' }}>
              <div className="card2 table-scroll">
                <div className="ch"><h3>Cảnh báo trong tuần</h3><span className="hint">{report.alerts?.length ?? 0} cảnh báo</span></div>
                {(report.alerts ?? []).length === 0 ? <EmptyState>Không có cảnh báo trong tuần.</EmptyState> : (
                  <table className="sa-table"><thead><tr><th>Mức độ</th><th>Nội dung</th><th>Workflow</th><th>Site</th></tr></thead>
                    <tbody>{report.alerts?.map((alert, index) => <tr key={index}><td><SeverityBadge severity={alert.severity} /></td><td>{alert.text}</td><td>{alert.workflow_code ? <span className="wf">{alert.workflow_code}</span> : '—'}</td><td>{alert.site || '—'}</td></tr>)}</tbody>
                  </table>
                )}
              </div>
              <div className="card2">
                <div className="ch"><h3>Việc đề xuất tuần tới</h3><span className="wf">WF08</span></div>
                <div className="cb">
                  {(report.next_actions ?? []).length === 0 ? <p className="hint">Chưa có việc đề xuất.</p> : (
                    <ol className="md">{report.next_actions?.map((action) => <li key={action.text}>{action.text}{action.ref ? <> (<Link href={`/seo/agent/items/${action.ref}`}>{action.ref}</Link>)</> : null}</li>)}</ol>
                  )}
                  <div style={{ marginTop: '0.6rem' }}><NoteSafe>Báo cáo chỉ để theo dõi. Mọi thay đổi trên website vẫn qua Cursor và cần “OK deploy”.</NoteSafe></div>
                </div>
              </div>
            </div>
            <div className="card2" style={{ marginTop: '0.8rem' }} data-sa="report-decision">
              <div className="ch"><h3>Duyệt báo cáo</h3><StatusChip status={report.status === 'pending_approval' ? 'pending' : report.status} /></div>
              <div className="cb">
                {approver && report.status === 'pending_approval' ? (
                  <>
                    <label className="lbl-ta" htmlFor="report-note">Ghi chú <span>* bắt buộc khi từ chối</span></label>
                    <textarea id="report-note" className={`ta${formError ? ' bad' : ''}`} value={note} onChange={(event) => setNote(event.target.value)} />
                    <div className="hint">Từ chối sẽ không lưu được nếu chưa có ghi chú.</div>
                    {formError ? <p className="error-card" role="alert">{formError}</p> : null}
                    <div className="decide">
                      <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('approve')}>✓ Duyệt</button>
                      <button type="button" className="btn btn-danger sm" disabled={busy} onClick={() => void decide('reject')}>✕ Từ chối</button>
                    </div>
                  </>
                ) : <p data-sa="approver-only">{approver ? statusLabel(report.status) : 'Chỉ CEO / MKL / Account Manager được duyệt'}</p>}
                {savedNote ? <p className="hint" role="status">{savedNote}</p> : null}
                <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                  <button type="button" className="btn btn-secondary sm" disabled={!report.pdf_url || !token} onClick={() => { if (token && report.pdf_url) void downloadSeoFile(token, report.pdf_url, 'bao-cao-tuan.pdf'); }}>Tải PDF</button>
                  <button type="button" className="btn btn-secondary sm" disabled={!report.pptx_url || !token} onClick={() => { if (token && report.pptx_url) void downloadSeoFile(token, report.pptx_url, 'bao-cao-tuan.pptx'); }}>Tải PPTX</button>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </SeoPageShell>
  );
}

export default function SeoReportDetailPage() {
  return <Suspense fallback={<SkeletonRows />}><ReportInner /></Suspense>;
}
