'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  downloadSeoReportExport,
  fetchSeoAlerts,
  fetchSeoAttribution,
  fetchSeoClients,
  fetchSeoDashboard,
  fetchSeoReportSchedules,
  staffMe,
  staffRefresh,
  type SeoDashboardData,
  type SeoHubClientRow,
  type SeoReportScheduleRow,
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
import { canViewSeoReports } from '@/lib/seo/caps';
import { seoGa4ReportEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { Ga4ChannelReport } from '@/components/seo-report/Ga4ChannelReport';
import { SeoGscTrendChart } from '@/lib/seo/charts';
import { formatAvgCtr, formatIctDateTime, nextSeoCustomerSearch, pickSeoCustomerId, withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';

const DASHBOARD_TYPES = [
  { key: 'executive', label: 'Executive' },
  { key: 'seo', label: 'SEO' },
  { key: 'content', label: 'Content' },
  { key: 'technical', label: 'Technical' },
  { key: 'aeo', label: 'AEO' },
  { key: 'ops', label: 'Ops' },
] as const;

type DashboardType = (typeof DASHBOARD_TYPES)[number]['key'];

function BarChart({ items, title }: { items: Array<{ label: string; value: number }>; title: string }) {
  const max = Math.max(...items.map((i) => i.value), 1);
  return (
    <div className="page-card stack-gap">
      <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>{title}</h2>
      <div style={{ display: 'grid', gap: '0.5rem' }}>
        {items.map((item) => (
          <div key={item.label} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ minWidth: 100, fontSize: '0.85rem' }}>{item.label}</span>
            <div
              style={{
                flex: 1,
                height: 20,
                background: 'var(--border, #eee)',
                borderRadius: 4,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${(item.value / max) * 100}%`,
                  height: '100%',
                  background: 'currentColor',
                  opacity: 0.6,
                }}
              />
            </div>
            <strong style={{ minWidth: 32, textAlign: 'right' }}>{item.value}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function SeoReportsPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Reporting Center" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoReportsContent />
    </Suspense>
  );
}

function SeoReportsContent() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [dashboardType, setDashboardType] = useState<DashboardType>('executive');
  const [dashboard, setDashboard] = useState<SeoDashboardData | null>(null);
  const [schedules, setSchedules] = useState<SeoReportScheduleRow[]>([]);
  const [alerts, setAlerts] = useState<Array<Record<string, unknown>>>([]);
  const [attribution, setAttribution] = useState<{
    summary: Record<string, unknown>;
    top_landing_pages: Array<Record<string, unknown>>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [exportBusy, setExportBusy] = useState(false);
  const [error, setError] = useState('');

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
      if (!canViewSeoReports(me)) {
        setError('Không có quyền SEO Reports');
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

  const selectedClient = useMemo(
    () => clients.find((c) => String(c.customer_id) === customerId),
    [clients, customerId],
  );

  const loadReports = useCallback(
    async (access: string, cid: number, type: DashboardType) => {
      setLoading(true);
      setError('');
      try {
        const [dashOut, schedOut, alertsOut, attrOut] = await Promise.all([
          fetchSeoDashboard(access, cid, type),
          fetchSeoReportSchedules(access, cid),
          fetchSeoAlerts(access, 'open', cid),
          fetchSeoAttribution(access, cid, 28),
        ]);
        setDashboard(dashOut.dashboard);
        setSchedules(schedOut.schedules);
        setAlerts(alertsOut.alerts);
        setAttribution({ summary: attrOut.summary, top_landing_pages: attrOut.top_landing_pages });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Không tải được báo cáo');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const cid = searchParams.get('customer_id');
    if (cid) setCustomerId(cid);
    const dt = searchParams.get('type') as DashboardType | null;
    if (dt && DASHBOARD_TYPES.some((d) => d.key === dt)) setDashboardType(dt);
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
      await loadReports(access, cid, dashboardType);
    })();
  }, [customerId, dashboardType, ensureAuth, loadReports]);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  const kpiCards = useMemo(() => {
    if (!dashboard) return [];
    const cards: Array<{ label: string; value: string }> = [];
    const gsc = dashboard.gsc ?? {};
    if (gsc.clicks != null) cards.push({ label: 'GSC Clicks (28d) · nguồn GSC', value: String(gsc.clicks) });
    if (gsc.impressions != null) cards.push({ label: 'Impressions · nguồn GSC', value: String(gsc.impressions) });
    if (gsc.avg_ctr != null) cards.push({ label: 'Avg CTR · nguồn GSC', value: formatAvgCtr(gsc.avg_ctr) });
    if (dashboard.avg_position != null) cards.push({ label: 'Vị trí TB · nguồn GSC', value: String(dashboard.avg_position) });
    if (dashboard.critical_issues != null) {
      cards.push({ label: 'Critical issues (lỗi kỹ thuật severity=critical, chưa đóng)', value: String(dashboard.critical_issues) });
    }
    const aeo = dashboard.aeo ?? {};
    if (aeo.coverage_pct != null) cards.push({ label: 'AEO coverage', value: `${aeo.coverage_pct}%` });
    if (dashboard.open_alerts != null) cards.push({ label: 'Open alerts (seo_alerts status=open của client)', value: String(dashboard.open_alerts) });
    if (dashboard.content_by_status) {
      const total = Object.values(dashboard.content_by_status).reduce((s, v) => s + v, 0);
      cards.push({ label: 'Content items', value: String(total) });
    }
    if (dashboard.severity) {
      const total = Object.values(dashboard.severity).reduce((s, v) => s + v, 0);
      cards.push({ label: 'Open issues', value: String(total) });
    }
    return cards;
  }, [dashboard]);

  const gscTrendPoints = useMemo(() => {
    return (dashboard?.gsc_trend ?? []).map((p) => ({
      date: p.stat_date,
      clicks: p.clicks,
      impressions: p.impressions,
    }));
  }, [dashboard]);

  async function handleExportCsv() {
    if (!customerId) return;
    const access = await ensureAuth();
    if (!access) return;
    setExportBusy(true);
    try {
      const { blob, filename } = await downloadSeoReportExport(access, Number.parseInt(customerId, 10), {
        type: dashboardType,
        format: 'csv',
        customer_label: selectedClient?.customer_name,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export CSV thất bại');
    } finally {
      setExportBusy(false);
    }
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Reporting Center"
      subtitle="S-12 · Dashboard, export, lịch báo cáo, alerts"
      actions={
        <Link href={withSeoCustomerHref('/seo/technical', { customerId })} className="btn btn-sm btn-secondary">
          Technical
        </Link>
      }
    >
      <div className="page-card stack-gap">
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
              Dashboard
              <select
                value={dashboardType}
                onChange={(e) => setDashboardType(e.target.value as DashboardType)}
              >
                {DASHBOARD_TYPES.map((d) => (
                  <option key={d.key} value={d.key}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!customerId || exportBusy}
              onClick={() => void handleExportCsv()}
            >
              {exportBusy ? 'Đang export…' : 'Export CSV'}
            </button>
          </div>

        {error && <p className="error">{error}</p>}

        {!customerId ? (
          <p className="muted">Chọn dự án để xem báo cáo.</p>
        ) : loading ? (
          <p className="muted">Đang tải…</p>
        ) : (
          <>
            {kpiCards.length > 0 && (
              <div className="channel-hub-summary">
                {kpiCards.map((kpi) => (
                  <div key={kpi.label} className="summary-card">
                    <p className="muted" style={{ margin: 0 }}>
                      {kpi.label}
                    </p>
                    <strong>{kpi.value}</strong>
                  </div>
                ))}
              </div>
            )}

            {gscTrendPoints.length > 0 && (
              <div className="page-card stack-gap">
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>GSC trend · nguồn Google Search Console</h2>
                <SeoGscTrendChart points={gscTrendPoints} days={dashboard?.days ?? 28} />
              </div>
            )}

            {dashboardType === 'seo' && (
              <div className="page-card stack-gap">
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>SEO · top query / page / vị trí</h2>
                <p className="muted">Kỳ trước: clicks {String(dashboard?.previous_gsc?.clicks ?? 'N/A')} · impressions {String(dashboard?.previous_gsc?.impressions ?? 'N/A')}</p>
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead><tr><th>Query</th><th>Clicks</th><th>Impressions</th><th>Vị trí</th></tr></thead>
                    <tbody>
                      {(dashboard?.top_queries ?? []).map((row) => (
                        <tr key={String(row.query)}><td>{String(row.query)}</td><td>{String(row.clicks ?? 0)}</td><td>{String(row.impressions ?? 0)}</td><td>{String(row.position ?? 'N/A')}</td></tr>
                      ))}
                      {!(dashboard?.top_queries ?? []).length && <tr><td colSpan={4} className="muted">Chưa có query GSC.</td></tr>}
                    </tbody>
                  </table>
                </div>
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead><tr><th>Page</th><th>Clicks</th><th>Impressions</th></tr></thead>
                    <tbody>
                      {(dashboard?.top_pages ?? []).map((row) => (
                        <tr key={String(row.page)}><td>{String(row.page)}</td><td>{String(row.clicks ?? 0)}</td><td>{String(row.impressions ?? 0)}</td></tr>
                      ))}
                      {!(dashboard?.top_pages ?? []).length && <tr><td colSpan={3} className="muted">Chưa có page GSC.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {dashboard?.content_chart && dashboard.content_chart.length > 0 && (
              <BarChart items={dashboard.content_chart} title="Content theo status" />
            )}

            {dashboard?.severity_chart && dashboard.severity_chart.length > 0 && (
              <BarChart items={dashboard.severity_chart} title="Issues theo severity" />
            )}

            {seoGa4ReportEnabled() && customerId ? <Ga4ChannelReport token={getAccessToken() || ''} customerId={customerId} /> : null}

            {attribution && (
              <div className="page-card stack-gap">
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Organic attribution (28 ngày) · nguồn GA4</h2>
                {attribution.summary.synced === false ? <p className="muted">GA4 chưa đồng bộ — số liệu hiện N/A, không hiện 0 giả.</p> : null}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
                    gap: '1rem',
                    marginBottom: '1rem',
                  }}
                >
                  {[
                    { label: 'Sessions', value: attribution.summary.sessions },
                    { label: 'Users', value: attribution.summary.users },
                    { label: 'Conversions', value: attribution.summary.conversions },
                    { label: 'Revenue', value: attribution.summary.revenue },
                    { label: 'Conv. rate', value: attribution.summary.conversion_rate },
                    { label: 'Rev/session', value: attribution.summary.revenue_per_session },
                  ].map((item) => (
                    <div key={item.label}>
                      <p className="muted" style={{ margin: 0 }}>
                        {item.label}
                      </p>
                      <strong>{attribution.summary.synced === false ? 'Chưa đồng bộ' : String(item.value ?? 'N/A')}</strong>
                    </div>
                  ))}
                </div>
                {attribution.top_landing_pages.length > 0 ? (
                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Landing page</th>
                          <th>Sessions</th>
                          <th>Conversions</th>
                          <th>Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {attribution.top_landing_pages.map((row, idx) => (
                          <tr key={String(row.landing_page ?? idx)}>
                            <td style={{ maxWidth: 320, wordBreak: 'break-all' }}>
                              {String(row.landing_page ?? '—')}
                            </td>
                            <td>{String(row.sessions ?? '—')}</td>
                            <td>{String(row.conversions ?? '—')}</td>
                            <td>{String(row.revenue ?? '—')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="muted">Chưa có GA4 organic landing pages — chạy sync GA4 trước.</p>
                )}
              </div>
            )}

            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Lịch báo cáo</h2>
              {schedules.length > 0 ? (
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Dashboard</th>
                        <th>Cadence</th>
                        <th>Recipients</th>
                        <th>Active</th>
                        <th>Next run</th>
                        <th>Last run</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schedules.map((s) => (
                        <tr key={s.id}>
                          <td>{s.dashboard_type}</td>
                          <td>{s.cadence}</td>
                          <td>{s.recipient_emails.join(', ') || '—'}</td>
                          <td>{s.active ? '✓' : '—'}</td>
                          <td>{formatIctDateTime(s.next_run_at)}</td>
                          <td>{formatIctDateTime(s.last_run_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">Chưa có lịch báo cáo tự động.</p>
              )}
            </div>

            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Open alerts</h2>
              <p className="muted">Open alerts = bản ghi seo_alerts status=open của client đang chọn. Critical issues = lỗi kỹ thuật severity critical chưa đóng.</p>
              {alerts.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                  {alerts.map((alert) => (
                    <li key={String(alert.id)} style={{ marginBottom: '0.5rem' }}>
                      <span className={alert.severity === 'critical' ? 'error' : 'muted'}>
                        [{String(alert.severity ?? 'info')}] {String(alert.message ?? '')}
                      </span>
                      {alert.link ? (
                        <>
                          {' '}
                          <Link href={withSeoCustomerHref(String(alert.link).replace('/crm/seo', '/seo'), { customerId: String(alert.customer_id ?? customerId) })} className="nav-link">
                            Xem
                          </Link>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Không có alert mở.</p>
              )}
            </div>
          </>
        )}
      </div>
    </SeoPageShell>
  );
}
