'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  addSeoRankKeyword,
  captureSeoRanks,
  fetchSeoClients,
  fetchSeoRankHistory,
  fetchSeoRankKeywords,
  importSeoRankCsv,
  syncSeoRankOnboarding,
  staffMe,
  staffRefresh,
  type SeoHubClientRow,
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
import { canViewSeoRanks, canWriteSeo } from '@/lib/seo/caps';
import { seoCompetitorEnabled, seoRankDepth100Enabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { previousSeoReportPeriod } from '@/lib/seo/report-period';
import { seoFetch } from '@/lib/seo-agent-api';
import { fetchCompetitorMetrics, type CompetitorMetricsScreen } from '@/lib/seo-agent-api';
import { downloadSeoRankCsvSample, nextSeoCustomerSearch, pickSeoCustomerId } from '@/lib/seo-uat-batch3';
import { normalizeRankPhrase } from '@/lib/seo-uat-consolidated';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';
import { useUploadProgress } from '@/components/ui/FileUploadProgress';
import { pushToast } from '@/lib/toast';

export default function SeoRanksPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Rank Tracker" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoRanksContent />
    </Suspense>
  );
}

function SeoRanksContent() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const searchParams = useSearchParams();
  const fileRef = useRef<HTMLInputElement>(null);
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [keywords, setKeywords] = useState<Array<Record<string, unknown>>>([]);
  const [history, setHistory] = useState<Array<Record<string, unknown>>>([]);
  const [sov, setSov] = useState<Record<string, unknown>>({});
  const [phrase, setPhrase] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [period, setPeriod] = useState(previousSeoReportPeriod);
  const [competitorMetrics, setCompetitorMetrics] = useState<CompetitorMetricsScreen | null>(null);
  const competitorOn = seoCompetitorEnabled();
  const depthOn = seoRankDepth100Enabled();
  const [depthView, setDepthView] = useState<{ top10: number | null; top100: number | null; top100Reason: string | null; rows: Array<{ keyword: string; rank: number | null; depth_used: number | null; source: string }> } | null>(null);
  const seoUpload = useUploadProgress();
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [importErrors, setImportErrors] = useState<Array<{ line: number; error: string }>>([]);

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) { router.replace('/login'); return null; }
    try {
      const me = await staffMe(access);
      setUser(me);
      if (!canViewSeoRanks(me)) { setError('Không có quyền Rank Tracker'); return null; }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) { clearSession(); router.replace('/login'); return null; }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      return out.access_token;
    }
  }, [router]);

  const loadData = useCallback(async (access: string, cid: number) => {
    setLoading(true);
    try {
      const out = await fetchSeoRankKeywords(access, cid);
      setKeywords(out.keywords);
      setSov(out.sov);
      const hist = await fetchSeoRankHistory(access, cid);
      setHistory(hist.snapshots ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải ranks');
    } finally {
      setLoading(false);
    }
  }, []);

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
    if (!competitorOn || !customerId || !period) return;
    const access = getAccessToken();
    if (!access) return;
    void fetchCompetitorMetrics(access, { customerId, period }).then((out) => setCompetitorMetrics(out.data)).catch(() => setCompetitorMetrics(null));
  }, [competitorOn, customerId, period]);

  useEffect(() => {
    const cid = Number.parseInt(customerId, 10);
    if (!customerId || Number.isNaN(cid)) return;
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      await loadData(access, cid);
    })();
  }, [customerId, ensureAuth, loadData]);

  function logout() {
    clearSession();
    router.push('/login');
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Rank Tracker + SOV"
      subtitle="Tracked keywords, nguồn SERP thật hoặc Chưa cấu hình nguồn SERP, share of voice"
    >
      <div className="page-card stack-gap">
        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'end' }}>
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
              style={{ display: 'block', marginTop: 4 }}
            >
              <option value="">— chọn —</option>
              {clients.map((c) => (
                <option key={c.customer_id} value={c.customer_id}>{seoClientOptionLabel(c, clients)}</option>
              ))}
            </select>
          </label>
          <div>
            <strong>SOV (top {String(sov.top_n ?? 10)}): {sov.sov_pct == null ? 'N/A – chưa có lần đo' : `${String(sov.sov_pct)}%`}</strong>
            <span className="muted"> — {String(sov.formula ?? `${String(sov.in_top_n ?? 0)}/${String(sov.measured ?? sov.tracked ?? 0)} đã đo`)}</span>
          </div>
          {canWriteSeo(user) && customerId && (
            <>
              <button type="button" disabled={busy} onClick={() => void (async () => {
                const access = await ensureAuth();
                if (!access) return;
                setBusy(true);
                try {
                  const out = await captureSeoRanks(access, Number(customerId));
                  const result = out.result as { captured?: number; errors?: string[] };
                  if ((result.captured ?? 0) === 0 && (result.errors ?? []).length) {
                    setError((result.errors ?? []).join(' · ') || 'Chưa cấu hình nguồn SERP');
                  } else {
                    setToast(`Đã đo ${String(result.captured ?? 0)} keyword`);
                  }
                  await loadData(access, Number(customerId));
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Capture failed');
                } finally { setBusy(false); }
              })()}>Capture ranks</button>
              <button type="button" disabled={busy} onClick={() => void (async () => {
                const access = await ensureAuth();
                if (!access) return;
                setBusy(true);
                try {
                  const out = await syncSeoRankOnboarding(access, Number(customerId));
                  setToast(`Đã đồng bộ ${out.synced} từ khóa khởi tạo`);
                  await loadData(access, Number(customerId));
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Đồng bộ từ khóa thất bại');
                } finally { setBusy(false); }
              })()}>Đồng bộ từ khóa khởi tạo</button>
              <input ref={fileRef} type="file" accept=".csv" style={{ display: 'none' }} onChange={() => void (async () => {
                const file = fileRef.current?.files?.[0];
                if (!file) return;
                const access = await ensureAuth();
                if (!access) return;
                setError('');
                setImportErrors([]);
                try {
                  const text = await file.text();
                  const out = await importSeoRankCsv(access, Number(customerId), text);
                  setImportErrors(out.errors ?? []);
                  if ((out.errors ?? []).length && out.snapshots === 0) {
                    setError('File CSV không hợp lệ. Xem lỗi từng dòng bên dưới.');
                  } else {
                    setToast(`Đã import ${out.snapshots} dòng · thêm ${out.tracked_added} keyword`);
                  }
                  await loadData(access, Number(customerId));
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Import CSV thất bại');
                } finally {
                  if (fileRef.current) fileRef.current.value = '';
                }
              })()} />
            {seoUpload.view}
              <button type="button" onClick={() => fileRef.current?.click()}>Import CSV</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadSeoRankCsvSample()}>
                Tải file CSV mẫu
              </button>
            </>
          )}
        </div>

        {canWriteSeo(user) && customerId && (
          <div style={{ display: 'flex', gap: '0.75rem' }}>
            <input placeholder="Keyword phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} style={{ flex: 1 }} />
            <button type="button" disabled={!phrase.trim() || busy} onClick={() => void (async () => {
              const access = await ensureAuth();
              if (!access) return;
              await addSeoRankKeyword(access, Number(customerId), { phrase: normalizeRankPhrase(phrase) });
              setPhrase('');
              await loadData(access, Number(customerId));
            })()}>Track keyword</button>
          </div>
        )}

        {canWriteSeo(user) && customerId ? (
          <div className="page-card stack-gap">
            <p className="muted" style={{ margin: 0 }}>
              Cột bắt buộc: <code>phrase</code> (hoặc <code>keyword</code>). Cột tuỳ chọn: <code>position</code> (số ≥ 1),
              <code> date</code> (YYYY-MM-DD), <code>url</code>, <code>source</code>.
            </p>
            {importErrors.length ? (
              <ul className="error" style={{ margin: 0, paddingLeft: '1.2rem' }}>
                {importErrors.map((row) => (
                  <li key={`${row.line}-${row.error}`}>Dòng {row.line}: {row.error}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {error && <p className="error">{error}</p>}
        {toast && <p className="muted">{toast}</p>}

        {loading ? <p className="muted">Đang tải…</p> : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Phrase</th>
                  <th>Position</th>
                  <th>Latest date</th>
                  <th>Target URL</th>
                </tr>
              </thead>
              <tbody>
                {keywords.map((k) => (
                  <tr key={String(k.id)}>
                    <td>{String(k.phrase)}</td>
                    <td>{k.latest_position != null ? String(k.latest_position) : '—'}</td>
                    <td className="muted">{k.latest_date != null ? String(k.latest_date) : '—'}</td>
                    <td>{String(k.target_url || '—')}</td>
                  </tr>
                ))}
                {!keywords.length && (
                  <tr>
                    <td colSpan={4} className="muted">
                      Chưa track keyword nào.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!loading && history.length > 0 ? (
          <div className="data-table-wrap">
            <h2 style={{ fontSize: '1rem' }}>Lịch sử thứ hạng</h2>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Ngày</th>
                  <th>Phrase</th>
                  <th>Position</th>
                  <th>Nguồn</th>
                  <th>URL</th>
                </tr>
              </thead>
              <tbody>
                {history.map((row) => (
                  <tr key={String(row.id)}>
                    <td>{String(row.snapshot_date ?? '—')}</td>
                    <td>{String(row.phrase ?? '—')}</td>
                    <td>{row.position != null ? String(row.position) : 'N/A'}</td>
                    <td>{String(row.source ?? '—')}</td>
                    <td>{String(row.url_found || '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {depthOn && customerId && (
          <div className="stack-gap">
            <button type="button" onClick={() => void (async () => {
              const access = getAccessToken();
              if (!access) return;
              const out = await seoFetch<{ data: { top10: number | null; top100: number | null; top100Reason: string | null; rows: Array<{ keyword: string; rank: number | null; depth_used: number | null; source: string }> } }>(access, `/api/v1/seo-agent/reports/rank-depth?customer_id=${customerId}&period=${period}`);
              setDepthView(out.data);
            })()}>Tải Top 10 / Top 100</button>
            {depthView && <p>Top 10: {depthView.top10 == null ? 'Chưa có dữ liệu' : depthView.top10}. Top 100: {depthView.top100 == null ? `Chưa có dữ liệu. Lý do: ${depthView.top100Reason}` : depthView.top100}.</p>}
            <ul>{(depthView?.rows ?? []).map((row) => <li key={row.keyword}>{row.keyword} · hạng {row.rank == null ? 'Chưa có dữ liệu' : row.rank} · depth {row.depth_used == null ? 'Chưa có dữ liệu' : row.depth_used} · nguồn {row.source}</li>)}</ul>
          </div>
        )}
        {competitorOn && customerId && (
          <div className="stack-gap">
            <label>Kỳ <input value={period} onChange={(event) => setPeriod(event.target.value)} /></label>
            <button type="button" onClick={() => void (async () => {
              const access = getAccessToken();
              if (!access) return;
              const out = await fetchCompetitorMetrics(access, { customerId, period });
              setCompetitorMetrics(out.data);
            })()}>Tải đối thủ trong top 10</button>
            {competitorMetrics?.gapReason && <p>Chưa có dữ liệu. Lý do: {competitorMetrics.gapReason}.</p>}
            <ul>
              {(competitorMetrics?.ranks ?? []).map((row) => (
                <li key={row.keyword}>
                  {row.keyword} · hạng khách {row.client_rank == null ? 'Chưa có dữ liệu' : row.client_rank} · nguồn {row.source}
                  {row.competitors.length ? ` · đối thủ: ${row.competitors.map((item) => `${item.domain} #${item.position}`).join(', ')}` : ' · không có đối thủ đã duyệt trong top 10'}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </SeoPageShell>
  );
}
