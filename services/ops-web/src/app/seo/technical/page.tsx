'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  captureSeoCwv,
  fetchSeoClients,
  fetchSeoCrawlSchedule,
  fetchSeoCwv,
  fetchSeoTechnicalIssues,
  importSeoTechnicalCsv,
  patchSeoTechnicalIssue,
  upsertSeoCrawlSchedule,
  staffMe,
  staffRefresh,
  type SeoHubClientRow,
  type SeoTechnicalIssueRow,
} from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';
import { canViewSeoTechnical, canWriteSeoTechnical } from '@/lib/seo/caps';
import { seoGscIndexEnabled, seoPsiDesktopEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { IndexingTab } from '@/components/seo-report/IndexingTab';
import { cwvCaptureMessage, nextSeoCustomerSearch, pickSeoCustomerId } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel, seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';
import { seoIssueLabel } from '@/lib/seo-issue-labels';

const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

function severityClass(sev: string): string {
  if (sev === 'critical') return 'error';
  if (sev === 'high') return 'badge';
  return 'muted';
}

export default function SeoTechnicalPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Technical Console" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoTechnicalContent />
    </Suspense>
  );
}

function SeoTechnicalContent() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const searchParams = useSearchParams();
  const indexingOn = seoGscIndexEnabled();
  const indexingTab = indexingOn && searchParams.get('tab') === 'indexing';
  const indexPeriod = (() => {
    const now = new Date(Date.now() + 7 * 3600_000);
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  })();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [issues, setIssues] = useState<SeoTechnicalIssueRow[]>([]);
  const [severityMatrix, setSeverityMatrix] = useState<Record<string, number>>({});
  const [severityFilter, setSeverityFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [cwvSummary, setCwvSummary] = useState<Record<string, unknown>>({});
  const [cwvDesktop, setCwvDesktop] = useState<Record<string, unknown> | null>(null);
  const [cwvHttps, setCwvHttps] = useState<Record<string, unknown> | null>(null);
  const [cwvSnapshots, setCwvSnapshots] = useState<Array<Record<string, unknown>>>([]);
  const desktopOn = seoPsiDesktopEnabled();
  const [crawlSchedule, setCrawlSchedule] = useState<Record<string, unknown> | null>(null);
  const [crawlFreq, setCrawlFreq] = useState('30');
  const [loading, setLoading] = useState(true);
  const [cwvBusy, setCwvBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return null;
    }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    try {
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      if (!canViewSeoTechnical(me)) {
        setError('Không có quyền SEO Technical');
        return null;
      }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) {
        clearSession();
        router.replace('/login');
        return null;
      }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      access = out.access_token;
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      return access;
    }
  }, [router]);

  const loadData = useCallback(
    async (access: string, cid: number) => {
      setLoading(true);
      setError('');
      try {
        const [issuesOut, cwvOut, crawlOut] = await Promise.all([
          fetchSeoTechnicalIssues(access, cid, {
            severity: severityFilter || undefined,
            status: statusFilter || undefined,
          }),
          fetchSeoCwv(access, cid),
          fetchSeoCrawlSchedule(access, cid),
        ]);
        setIssues(issuesOut.issues);
        setSeverityMatrix(issuesOut.severity_matrix ?? {});
        setCwvSummary(cwvOut.summary ?? {});
        setCwvDesktop((cwvOut as { desktop?: Record<string, unknown> }).desktop ?? null);
        setCwvHttps((cwvOut as { https?: Record<string, unknown> }).https ?? null);
        setCwvSnapshots(cwvOut.snapshots ?? []);
        setCrawlSchedule(crawlOut.schedule);
        setCrawlFreq(String(crawlOut.schedule?.frequency_days ?? 30));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Không tải được technical console');
      } finally {
        setLoading(false);
      }
    },
    [severityFilter, statusFilter],
  );

  useEffect(() => {
    const cid = searchParams.get('customer_id');
    if (cid) setCustomerId(cid);
  }, [searchParams]);

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      const out = await fetchSeoClients(access);
      setClients(out.clients);
      setCustomerId((prev) =>
        pickSeoCustomerId({
          urlCustomerId: searchParams.get('customer_id'),
          currentCustomerId: prev,
          firstClientId: out.clients[0]?.customer_id,
        }),
      );
    })();
  }, [ensureAuth, customerId, searchParams]);

  useEffect(() => {
    const cid = Number.parseInt(customerId, 10);
    if (!customerId || Number.isNaN(cid)) return;
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      await loadData(access, cid);
    })();
  }, [customerId, ensureAuth, loadData]);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  const canWrite = canWriteSeoTechnical(user);

  const matrixTotal = useMemo(
    () => SEVERITIES.reduce((sum, s) => sum + (severityMatrix[s] ?? 0), 0),
    [severityMatrix],
  );

  async function handleImportCsv() {
    if (!canWrite || !customerId) return;
    const csv = window.prompt('Dán nội dung CSV (url,issue_type,severity,description)');
    if (!csv) return;
    const access = await ensureAuth();
    if (!access) return;
    try {
      const out = await importSeoTechnicalCsv(access, Number.parseInt(customerId, 10), csv);
      setToast(`Đã import ${out.imported} issue`);
      await loadData(access, Number.parseInt(customerId, 10));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import thất bại');
    }
  }

  async function handlePatchStatus(issueId: number, status: string) {
    if (!canWrite) return;
    const access = await ensureAuth();
    if (!access || !customerId) return;
    try {
      await patchSeoTechnicalIssue(access, issueId, { status });
      await loadData(access, Number.parseInt(customerId, 10));
      setToast(`Đã cập nhật issue #${issueId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cập nhật thất bại');
    }
  }

  async function handleCaptureCwv() {
    if (!canWrite || !customerId) return;
    const access = await ensureAuth();
    if (!access) return;
    setCwvBusy(true);
    try {
      const out = await captureSeoCwv(access, Number.parseInt(customerId, 10));
      const message = cwvCaptureMessage(out);
      if (message.tone === 'error') setError(message.text);
      else setToast(message.text);
      await loadData(access, Number.parseInt(customerId, 10));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Capture CWV thất bại. Kiểm tra PageSpeed API key hoặc domain của client.');
    } finally {
      setCwvBusy(false);
    }
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Technical Console"
      subtitle="S-09 · Issues, severity matrix, Core Web Vitals"
      actions={
        <Link href={customerId ? `/seo/reports?customer_id=${customerId}` : '/seo/reports'} className="btn btn-sm btn-secondary">
          Báo cáo
        </Link>
      }
    >
      <div className="page-card stack-gap">
        {indexingOn ? (
          <p className="sa-actions" data-sa="technical-tabs">
            <Link className="btn btn-secondary sm" href={customerId ? `/seo/technical?customer_id=${customerId}` : '/seo/technical'}>Kỹ thuật</Link>
            <Link className="btn btn-secondary sm" href={customerId ? `/seo/technical?customer_id=${customerId}&tab=indexing` : '/seo/technical?tab=indexing'}>Lập chỉ mục & sitemap</Link>
          </p>
        ) : null}
        {indexingTab ? (
          <>
            <label>
              Client
              <select
                value={customerId}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomerId(next);
                  const qs = nextSeoCustomerSearch(searchParams.toString(), next);
                  const params = new URLSearchParams(qs);
                  params.set('tab', 'indexing');
                  const period = searchParams.get('period');
                  if (period) params.set('period', period);
                  router.replace(`?${params.toString()}`, { scroll: false });
                }}
              >
                <option value="">— Chọn dự án —</option>
                {clients.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {seoClientOptionLabel(c, clients)}
                  </option>
                ))}
              </select>
            </label>
            <IndexingTab
              token={getAccessToken() || ''}
              customerId={customerId}
              period={searchParams.get('period') || indexPeriod}
              canWrite={canWrite}
              onPeriodChange={(period) => {
                const params = new URLSearchParams(searchParams.toString());
                params.set('tab', 'indexing');
                if (customerId) params.set('customer_id', customerId);
                params.set('period', period);
                router.replace(`?${params.toString()}`, { scroll: false });
              }}
            />
          </>
        ) : (
        <>
        <div className="form-row" style={{ alignItems: 'end', gap: '1rem', flexWrap: 'wrap' }}>
            <label>
              Client
              <select
                value={customerId}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomerId(next);
                  const qs = nextSeoCustomerSearch(searchParams.toString(), next);
                  router.replace(qs ? `?${qs}` : '?', { scroll: false });
                }}
              >
                <option value="">— Chọn dự án —</option>
                {clients.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {seoClientOptionLabel(c, clients)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Severity
              <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)}>
                <option value="">Tất cả</option>
                {SEVERITIES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Status
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="">Tất cả</option>
                <option value="open">Open</option>
                <option value="in_progress">In progress</option>
                <option value="closed">Closed</option>
                <option value="verified">Verified</option>
              </select>
            </label>
            {canWrite && (
              <button type="button" className="btn btn-sm" onClick={() => void handleImportCsv()}>
                Import CSV
              </button>
            )}
          </div>

        {error && <p className="error">{error}</p>}
        {toast && <p className="badge">{toast}</p>}

        {!customerId ? (
          <p className="muted">Chọn dự án để xem lỗi kỹ thuật.</p>
        ) : loading ? (
          <p className="muted">Đang tải…</p>
        ) : (
          <>
            <div
              className="channel-hub-summary"
            >
              {SEVERITIES.map((s) => (
                <div key={s} className="summary-card">
                  <p className="muted" style={{ margin: 0, textTransform: 'capitalize' }}>
                    {s}
                  </p>
                  <strong className={severityClass(s)}>{severityMatrix[s] ?? 0}</strong>
                </div>
              ))}
              <div className="summary-card">
                <p className="muted" style={{ margin: 0 }}>
                  Tổng
                </p>
                <strong>{matrixTotal}</strong>
              </div>
            </div>

            <div className="page-card stack-gap">
              <div className="page-header" style={{ marginBottom: '0.75rem' }}>
                <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Core Web Vitals</h2>
                {canWrite && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={cwvBusy}
                    onClick={() => void handleCaptureCwv()}
                  >
                    {cwvBusy ? 'Đang capture…' : 'Capture CWV'}
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
                <span><span className="muted">Tỷ lệ đạt: </span><strong>{cwvSummary.pass_rate_pct == null ? 'N/A' : `${String(cwvSummary.pass_rate_pct)}%`}</strong></span>
                <span><span className="muted">Mẫu số: </span><strong>{String(cwvSummary.pass_count ?? 0)}/{String(Math.max(0, Number(cwvSummary.snapshot_count ?? 0) - Number(cwvSummary.incomplete_count ?? 0)))}</strong></span>
                <span><span className="muted">URL: </span><strong>{String(cwvSummary.url_count ?? cwvSummary.snapshot_count ?? 0)}</strong></span>
                <span><span className="muted">Thiết bị: </span><strong>{String(cwvSummary.device ?? 'mobile')}</strong></span>
                <span><span className="muted">Nguồn: </span><strong>{String(cwvSummary.source ?? 'Lab PageSpeed')}</strong></span>
                <span><span className="muted">LCP TB: </span><strong>{cwvSummary.avg_lcp_ms != null ? `${String(cwvSummary.avg_lcp_ms)} ms` : 'N/A'}</strong></span>
                <span><span className="muted">INP TB: </span><strong>{cwvSummary.avg_inp_ms != null ? `${String(cwvSummary.avg_inp_ms)} ms` : 'N/A – thiếu INP'}</strong></span>
                <span><span className="muted">CLS TB: </span><strong>{cwvSummary.avg_cls != null ? String(cwvSummary.avg_cls) : 'N/A'}</strong></span>
                <span><span className="muted">Đo lúc: </span><strong>{String(cwvSummary.checked_at ?? '—')}</strong></span>
                <span className="muted">{String(cwvSummary.formula ?? '')}</span>
                {!Object.keys(cwvSummary).length && <span className="muted">Chưa có snapshot CWV.</span>}
              </div>
              {desktopOn ? (
                <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
                  <span><span className="muted">Desktop tỷ lệ đạt: </span><strong>{cwvDesktop?.pass_rate_pct == null ? 'Chưa có dữ liệu' : `${String(cwvDesktop.pass_rate_pct)}%`}</strong></span>
                  <span><span className="muted">Desktop LCP lab: </span><strong>{cwvDesktop?.avg_lcp_ms != null ? `${String(cwvDesktop.avg_lcp_ms)} ms` : 'Chưa có dữ liệu'}</strong></span>
                  <span><span className="muted">Mobile LCP field: </span><strong>{cwvSummary.avg_field_lcp_ms != null ? `${String(cwvSummary.avg_field_lcp_ms)} ms` : 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập'}</strong></span>
                  <span><span className="muted">Mobile INP field: </span><strong>{cwvSummary.avg_field_inp_ms != null ? `${String(cwvSummary.avg_field_inp_ms)} ms` : 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập'}</strong></span>
                  <span><span className="muted">Mobile CLS field: </span><strong>{cwvSummary.avg_field_cls != null ? String(cwvSummary.avg_field_cls) : 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập'}</strong></span>
                  <span><span className="muted">HTTPS: </span><strong>{cwvHttps?.https_pages == null || cwvHttps?.pages == null ? `Chưa có dữ liệu. Lý do: ${String(cwvHttps?.reason ?? 'chưa crawl WF01')}` : `${String(cwvHttps.https_pages)}/${String(cwvHttps.pages)}`}</strong></span>
                </div>
              ) : null}
              {cwvSnapshots.length > 0 && (
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>URL</th>
                        {desktopOn ? <th>Thiết bị</th> : null}
                        <th>LCP</th>
                        <th>INP</th>
                        <th>CLS</th>
                        {desktopOn ? <th>LCP field</th> : null}
                        <th>Rating</th>
                        <th>Checked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cwvSnapshots.map((row, idx) => (
                        <tr key={String(row.id ?? idx)}>
                          <td style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {String(row.url ?? '—')}
                          </td>
                          {desktopOn ? <td>{String(row.device ?? 'mobile')}</td> : null}
                          <td>{String(row.lcp_ms ?? row.lcp ?? '—')}</td>
                          <td>{row.inp_ms == null && row.inp == null ? 'N/A' : String(row.inp_ms ?? row.inp)}</td>
                          <td>{String(row.cls ?? '—')}</td>
                          {desktopOn ? <td>{row.field_available === true && row.field_lcp_ms != null ? String(row.field_lcp_ms) : 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập'}</td> : null}
                          <td>{String(row.cwv_rating ?? row.rating ?? '—')}</td>
                          <td>{String(row.checked_at ?? '—')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="page-card stack-gap">
              <h2 style={{ margin: '0 0 0.75rem', fontSize: '1.1rem' }}>Crawl connector (Gate E2)</h2>
              {crawlSchedule ? (
                <>
                  <p className="muted" style={{ marginTop: 0 }}>
                    Webhook: <code>{String(crawlSchedule.ingest_url ?? '')}</code>
                    {' · '}Secret: <code>{String(crawlSchedule.webhook_secret ?? '').slice(0, 8)}…</code>
                    {' · '}Last ingest: {String(crawlSchedule.last_ingest_at ?? '—')}
                  </p>
                  {canWrite && (
                    <div className="form-row" style={{ alignItems: 'end', gap: '0.75rem' }}>
                      <label>
                        Frequency (days)
                        <input
                          type="number"
                          min={7}
                          value={crawlFreq}
                          onChange={(e) => setCrawlFreq(e.target.value)}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          const access = getAccessToken();
                          const cid = Number.parseInt(customerId, 10);
                          if (!access || Number.isNaN(cid)) return;
                          void upsertSeoCrawlSchedule(access, cid, {
                            frequency_days: Number.parseInt(crawlFreq, 10) || 30,
                            active: true,
                          }).then(async () => {
                            setToast('Đã lưu crawl schedule');
                            await loadData(access, cid);
                          });
                        }}
                      >
                        Lưu schedule
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <p className="muted">
                  Chưa cấu hình crawl webhook.
                  {canWrite && customerId ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          const access = getAccessToken();
                          const cid = Number.parseInt(customerId, 10);
                          if (!access || Number.isNaN(cid)) return;
                          void upsertSeoCrawlSchedule(access, cid, { frequency_days: 30, active: true }).then(
                            async () => {
                              setToast('Đã tạo crawl schedule');
                              await loadData(access, cid);
                            },
                          );
                        }}
                      >
                        Tạo schedule
                      </button>
                    </>
                  ) : null}
                </p>
              )}
            </div>

            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>URL</th>
                    <th>Loại</th>
                    <th>Diễn giải</th>
                    <th>Severity</th>
                    <th>Status</th>
                    <th>Mô tả</th>
                    <th>Lần đầu</th>
                    <th>Lần kiểm tra cuối</th>
                    {canWrite && <th />}
                  </tr>
                </thead>
                <tbody>
                  {issues.map((issue) => (
                    <tr key={issue.id}>
                      <td style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {issue.url}
                      </td>
                      <td>{issue.issue_type}</td>
                      <td>{seoIssueLabel(issue.issue_type).labelVi}</td>
                      <td>
                        <span className={severityClass(issue.severity)}>{issue.severity}</span>
                      </td>
                      <td>{seoStatusLabelVi(issue.status)}</td>
                      <td>{issue.description || '—'}</td>
                      <td>{issue.discovered_at ?? '—'}</td>
                      <td>{issue.last_checked_at ?? issue.discovered_at ?? '—'}</td>
                      {canWrite && (
                        <td>
                          {issue.status === 'open' && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void handlePatchStatus(issue.id, 'in_progress')}
                            >
                              → Progress
                            </button>
                          )}
                          {issue.status === 'in_progress' && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void handlePatchStatus(issue.id, 'closed')}
                            >
                              → Close
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              {!issues.length && <p className="muted">Không có issue phù hợp bộ lọc.</p>}
            </div>
          </>
        )}
        </>
        )}
      </div>
    </SeoPageShell>
  );
}
