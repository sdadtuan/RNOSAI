'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  fetchSeoAutomationsStatus,
  fetchSeoClients,
  runSeoAutomationsAlertChecks,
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
import { canConfigureSeoSettings, canViewSeoAutomations } from '@/lib/seo/caps';
import { formatIctDateTime, nextSeoCustomerSearch, pickSeoCustomerId, withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';

export default function SeoAutomationsPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Automations" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoAutomationsContent />
    </Suspense>
  );
}

function SeoAutomationsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [summary, setSummary] = useState<Record<string, unknown>>({});
  const [syncRuns, setSyncRuns] = useState<Array<Record<string, unknown>>>([]);
  const [recentJobs, setRecentJobs] = useState<Array<Record<string, unknown>>>([]);
  const [openAlerts, setOpenAlerts] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) { router.replace('/login'); return null; }
    try {
      const me = await staffMe(access);
      setUser(me);
      if (!canViewSeoAutomations(me)) { setError('Không có quyền Automations'); return null; }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) { clearSession(); router.replace('/login'); return null; }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      return out.access_token;
    }
  }, [router]);

  const loadData = useCallback(async (access: string, cid?: number) => {
    setLoading(true);
    try {
      const out = await fetchSeoAutomationsStatus(access, cid);
      setSummary(out.summary);
      setSyncRuns(out.sync_runs);
      setRecentJobs(out.recent_jobs);
      setOpenAlerts(out.open_alerts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải automations');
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
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      const cid = customerId ? Number.parseInt(customerId, 10) : undefined;
      await loadData(access, cid && !Number.isNaN(cid) ? cid : undefined);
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
      title="Automations & Alerts"
      subtitle="Sync runs, job queue, alert checks — S-13"
      actions={
        <Link href={withSeoCustomerHref('/seo/reports', { customerId })} className="btn btn-sm btn-secondary">
          Reports
        </Link>
      }
    >
      <div className="page-card stack-gap">
        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'end' }}>
          <label>
            Client filter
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
              <option value="">Tất cả</option>
              {clients.map((c) => (
                <option key={c.customer_id} value={c.customer_id}>{seoClientOptionLabel(c, clients)}</option>
              ))}
            </select>
          </label>
          {canConfigureSeoSettings(user) && (
            <button type="button" onClick={() => void (async () => {
              const access = await ensureAuth();
              if (!access) return;
              const out = await runSeoAutomationsAlertChecks(access);
              setToast(`Alert checks: ${out.created.length} created`);
              const cid = customerId ? Number.parseInt(customerId, 10) : undefined;
              await loadData(access, cid && !Number.isNaN(cid) ? cid : undefined);
            })()}>Run alert checks</button>
          )}
        </div>

        {!loading && (
          <div className="channel-hub-summary">
            <div className="summary-card">
              <span className="muted">Failed sync (7d)</span>
              <strong>{String(summary.failed_sync_runs_7d ?? 0)}</strong>
            </div>
            <div className="summary-card">
              <span className="muted">Open alerts (seo_alerts status=open của client)</span>
              <strong>{String(summary.open_alerts ?? 0)}</strong>
            </div>
            <div className="summary-card">
              <span className="muted">Pending SEO jobs</span>
              <strong>{String(summary.pending_seo_jobs ?? 0)}</strong>
            </div>
            <div className="summary-card">
              <span className="muted">Jobs enabled</span>
              <strong>{summary.jobs_enabled ? 'yes' : 'no'}</strong>
            </div>
          </div>
        )}

        {error && <p className="error">{error}</p>}
        {toast && <p className="muted">{toast}</p>}

        {loading ? <p className="muted">Đang tải…</p> : (
          <>
            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1rem' }}>Recent sync runs</h2>
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Run ID</th>
                      <th>Client</th>
                      <th>Source</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th>Rows</th>
                      <th>Error</th>
                      <th>Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {syncRuns.map((r) => (
                      <tr key={String(r.id)}>
                        <td>{String(r.id ?? '—')}</td>
                        <td>{String(r.customer_id ?? customerId ?? '—')}</td>
                        <td>{String(r.source)}</td>
                        <td>{String(r.status)}</td>
                        <td className="muted">{formatIctDateTime(r.started_at != null ? String(r.started_at) : null)}</td>
                        <td>{String(r.rows_imported ?? 0)}</td>
                        <td>{String(r.error ?? r.error_message ?? '—')}</td>
                        <td>{r.cost_usd != null ? String(r.cost_usd) : '—'}</td>
                      </tr>
                    ))}
                    {!syncRuns.length && (
                      <tr>
                        <td colSpan={8} className="muted">
                          Chưa có sync run.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1rem' }}>Recent SEO jobs</h2>
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Run ID</th>
                      <th>Client</th>
                      <th>Workflow</th>
                      <th>Status</th>
                      <th>Created</th>
                      <th>Error</th>
                      <th>Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentJobs.map((j) => (
                      <tr key={String(j.id)}>
                        <td>{String(j.id ?? '—')}</td>
                        <td>{String(j.customer_id ?? customerId ?? '—')}</td>
                        <td>{String(j.job_type ?? j.workflow_code ?? '—')}</td>
                        <td>{String(j.status)}</td>
                        <td className="muted">{formatIctDateTime(j.created_at != null ? String(j.created_at) : null)}</td>
                        <td>{String(j.error ?? j.error_message ?? '—')}</td>
                        <td>{j.cost_usd != null ? String(j.cost_usd) : '—'}</td>
                      </tr>
                    ))}
                    {!recentJobs.length && (
                      <tr>
                        <td colSpan={7} className="muted">
                          Chưa có job.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1rem' }}>Open alerts</h2>
              <ul style={{ margin: 0, paddingLeft: '1.25rem' }}>
                {openAlerts.map((a) => (
                  <li key={String(a.id)}>
                    {String(a.message)} <span className="muted">({String(a.alert_type)} · client {String(a.customer_id ?? '—')})</span>
                    {a.link ? (
                      <>
                        {' '}
                        <Link href={withSeoCustomerHref(String(a.link).replace('/crm/seo', '/seo'), { customerId: String(a.customer_id ?? customerId) })} className="nav-link">Xem</Link>
                      </>
                    ) : null}
                  </li>
                ))}
                {!openAlerts.length && <li className="muted">Không có alert mở.</li>}
              </ul>
            </div>
          </>
        )}
      </div>
    </SeoPageShell>
  );
}
