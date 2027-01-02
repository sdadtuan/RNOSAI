'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  exportSeoClickhouse,
  fetchSeoAttribution,
  fetchSeoBiDashboard,
  fetchSeoBiParity,
  fetchSeoBiStatus,
  fetchSeoClients,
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
  type StoredStaffUser,
} from '@/lib/auth';
import { canViewSeoBi } from '@/lib/seo/caps';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';
import { fillGscCalendarDays, ga4MetricLabel } from '@/lib/seo-uat-consolidated';
import { seoGa4ReportEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';

export default function SeoBiPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="SEO BI" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoBiContent />
    </Suspense>
  );
}

function SeoBiContent() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [status, setStatus] = useState<Record<string, unknown>>({});
  const [dashboard, setDashboard] = useState<Record<string, unknown>>({});
  const [parity, setParity] = useState<Record<string, unknown>>({});
  const [attribution, setAttribution] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(true);
  const [exportBusy, setExportBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) { router.replace('/login'); return null; }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    try {
      const me = await staffMe(access);
      setUser(me);
      if (!canViewSeoBi(me)) { setError('Không có quyền SEO BI'); return null; }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) { clearSession(); router.replace('/login'); return null; }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      return out.access_token;
    }
  }, [router]);

  const load = useCallback(async (token: string, cid?: string) => {
    const [st, dash, par] = await Promise.all([
      fetchSeoBiStatus(token),
      fetchSeoBiDashboard(token, cid ? Number(cid) : undefined, 28),
      fetchSeoBiParity(token, 7),
    ]);
    setStatus(st as unknown as Record<string, unknown>);
    setDashboard(dash as unknown as Record<string, unknown>);
    setParity(par as unknown as Record<string, unknown>);
    if (cid) {
      const attr = await fetchSeoAttribution(token, Number(cid), 28);
      setAttribution(attr as unknown as Record<string, unknown>);
    } else {
      setAttribution({});
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const token = await ensureAuth();
      if (!token) { setLoading(false); return; }
      try {
        const hub = await fetchSeoClients(token);
        setClients(hub.clients ?? []);
        const qCid = searchParams.get('customer_id') ?? '';
        const initial = qCid || String(hub.clients?.[0]?.customer_id ?? '');
        setCustomerId(initial);
        await load(token, initial || undefined);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Lỗi tải BI');
      } finally {
        setLoading(false);
      }
    })();
  }, [ensureAuth, load, searchParams]);

  const gscSeries = useMemo(
    () => fillGscCalendarDays((dashboard.gsc_series as Array<Record<string, unknown>>) ?? [], 28),
    [dashboard.gsc_series],
  );

  const onExport = async () => {
    const token = getAccessToken();
    if (!token) return;
    setExportBusy(true);
    try {
      const out = await exportSeoClickhouse(token);
      setToast(out.ok ? `Đã enqueue export (${out.mode})` : `Export thất bại: ${out.error ?? out.mode}`);
    } catch (e) {
      setToast(e instanceof Error ? e.message : 'Export lỗi');
    } finally {
      setExportBusy(false);
    }
  };

  function logout() {
    clearSession();
    router.push('/login');
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={loading && !user}
      title="SEO BI & Grafana (Gate D)"
      subtitle={`ClickHouse export, parity sample 7 ngày, organic attribution. Grafana: ${String(status.grafana_dashboard ?? 'deploy/grafana/seo-ops-dashboard.json')}`}
      actions={
        <>
          <button type="button" className="btn btn-sm" disabled={exportBusy} onClick={() => void onExport()}>
            {exportBusy ? 'Đang export…' : 'Export facts → ClickHouse'}
          </button>
          <Link href="/seo/automations" className="btn btn-sm btn-secondary">
            Automations & timers
          </Link>
        </>
      }
    >
      <div className="page-card stack-gap">
        {error ? <p className="error">{error}</p> : null}
        {toast ? <p className="badge">{toast}</p> : null}
        {loading ? <p className="muted">Đang tải SEO BI…</p> : null}

        {!loading ? (
          <>
            <div className="page-card stack-gap">
              <h2>Infra status</h2>
              <ul>
                <li>ClickHouse: {status.clickhouse_configured ? 'configured' : 'chưa cấu hình'}</li>
                <li>BI export: {status.bi_export_enabled ? 'enabled' : 'disabled'}</li>
                <li>CWV stub: {status.cwv_stub ? 'ON (pilot)' : 'OFF (prod PageSpeed)'}</li>
                <li>
                  SERP provider: <code>{String(status.serp_provider ?? 'stub')}</code>
                </li>
              </ul>
            </div>

            <div className="page-card stack-gap">
              <h2>Client filter</h2>
              <select
                value={customerId}
                onChange={(e) => {
                  const v = e.target.value;
                  setCustomerId(v);
                  const token = getAccessToken();
                  if (token) void load(token, v || undefined);
                }}
              >
                <option value="">Tất cả dự án</option>
                {clients.map((c) => (
                  <option key={c.customer_id} value={String(c.customer_id)}>
                    {seoClientOptionLabel(c, clients)}
                  </option>
                ))}
              </select>
            </div>

            <div className="page-card stack-gap">
              <h2>GSC trend (28 ngày) · nguồn Google Search Console</h2>
              <p>
                Clicks: <strong>{dashboard.totals ? Number((dashboard.totals as Record<string, number>)?.clicks ?? 0) : 'N/A'}</strong>
                {' · '}
                Impressions:{' '}
                <strong>{dashboard.totals ? Number((dashboard.totals as Record<string, number>)?.impressions ?? 0) : 'N/A'}</strong>
              </p>
              {gscSeries.some((row) => !row.missing) ? (
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Ngày</th>
                        <th>Clicks</th>
                        <th>Impressions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {gscSeries.map((row) => (
                        <tr key={String(row.stat_date)}>
                          <td>{String(row.stat_date)}</td>
                          <td>{row.missing ? 'N/A' : Number(row.clicks)}</td>
                          <td>{row.missing ? 'N/A' : Number(row.impressions)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">Chưa có GSC daily stats — chạy sync GSC trước. Ngày thiếu hiện N/A, không điền 0.</p>
              )}
            </div>

            <div className="page-card stack-gap">
              <h2>BI parity sample (7 ngày)</h2>
              <p>Metrics có facts: {(parity.metrics as string[] | undefined)?.join(', ') || '—'}</p>
              <pre style={{ fontSize: '0.85rem', overflow: 'auto' }}>
                {JSON.stringify(parity.totals_by_metric ?? {}, null, 2)}
              </pre>
            </div>

            {customerId ? (
              <div className="page-card stack-gap">
                <h2>Organic attribution — {seoClientOptionLabel(clients.find((c) => String(c.customer_id) === customerId) ?? { customer_id: customerId, customer_name: '', domains: [] }, clients)} · nguồn GA4</h2>
                {((attribution.summary as Record<string, unknown> | undefined)?.synced === false) ? <p className="muted">GA4 chưa đồng bộ.</p> : null}
                <ul>
                  <li>Sessions: {ga4MetricLabel((attribution.summary as Record<string, unknown> | undefined)?.synced !== false, (attribution.summary as Record<string, unknown> | undefined)?.sessions)}</li>
                  <li>Users: {ga4MetricLabel((attribution.summary as Record<string, unknown> | undefined)?.synced !== false, (attribution.summary as Record<string, unknown> | undefined)?.users)}</li>
                  <li>Conversions: {ga4MetricLabel((attribution.summary as Record<string, unknown> | undefined)?.synced !== false, (attribution.summary as Record<string, unknown> | undefined)?.conversions)}</li>
                  <li>Revenue: {ga4MetricLabel((attribution.summary as Record<string, unknown> | undefined)?.synced !== false, (attribution.summary as Record<string, unknown> | undefined)?.revenue)}</li>
                </ul>
                {seoGa4ReportEnabled() ? (
                  <p><Link href={`/seo/reports?customer_id=${encodeURIComponent(customerId)}`}>Xem GA4 theo kênh tại /seo/reports</Link></p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </SeoPageShell>
  );
}
