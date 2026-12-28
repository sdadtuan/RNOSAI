'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { DetailPageLayout } from '@/components/layout';
import { SeoPageShell } from '@/components/seo';
import { SeoClientWorkspaceNav } from '@/components/SeoClientWorkspaceNav';
import {
  fetchSeoClientTasks,
  fetchSeoClientWorkspace,
  fetchSeoGa4OAuthUrl,
  fetchSeoGscOAuthUrl,
  staffMe,
  staffRefresh,
  triggerSeoClientSync,
  updateSeoClientSettings,
  updateSeoClientSite,
  type SeoClientTasksResponse,
  type SeoClientWorkspaceResponse,
} from '@/lib/api';
import { seoDomainChangeWarning } from '@/lib/seo-client-site-edit';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';
import { canConfigureSeoSettings, canViewSeoClientWorkspace } from '@/lib/seo/caps';
import { formatIctDateTime } from '@/lib/seo-uat-batch3';
import { formatSeoProjectLabel, primarySeoDomain, seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';
import type { SeoClientTab } from '@/lib/seo/types';

function parseTab(raw: string | null): SeoClientTab {
  if (raw === 'tasks' || raw === 'settings') return raw;
  return 'overview';
}

export default function SeoClientWorkspacePage() {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const customerId = Number.parseInt(String(params.id ?? ''), 10);
  const tab = parseTab(searchParams.get('tab'));

  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [workspace, setWorkspace] = useState<SeoClientWorkspaceResponse | null>(null);
  const [tasks, setTasks] = useState<SeoClientTasksResponse | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState<'gsc' | 'ga4' | null>(null);

  const [domainsText, setDomainsText] = useState('');
  const [siteDrafts, setSiteDrafts] = useState<Array<{ id: string; project_name: string; domain: string; industry: string }>>([]);
  const [marketsText, setMarketsText] = useState('');
  const [industry, setIndustry] = useState('');
  const [contractTier, setContractTier] = useState('standard');
  const [notes, setNotes] = useState('');
  const [gscSiteUrl, setGscSiteUrl] = useState('');
  const [ga4PropertyId, setGa4PropertyId] = useState('');
  const [connecting, setConnecting] = useState<'gsc' | 'ga4' | null>(null);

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
      if (!canViewSeoClientWorkspace(me)) {
        setError('Không có quyền SEO/AEO workspace');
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

  const loadWorkspace = useCallback(
    async (access: string) => {
      if (!Number.isFinite(customerId)) {
        setError('Mã dự án không hợp lệ');
        return;
      }
      setLoading(true);
      setError('');
      try {
        const data = await fetchSeoClientWorkspace(access, customerId);
        setWorkspace(data);
        setDomainsText((data.settings.domains ?? []).join('\n'));
        setSiteDrafts((data.sites ?? []).map((site) => ({
          id: site.id,
          project_name: site.project_name ?? '',
          domain: site.domain ?? '',
          industry: site.industry ?? '',
        })));
        setMarketsText((data.settings.markets ?? []).join(', '));
        setIndustry(data.settings.industry ?? '');
        setContractTier(data.settings.contract_tier ?? 'standard');
        setNotes(data.settings.notes ?? '');
        const gscSite = data.integrations.gsc.site_url ?? data.settings.domains[0] ?? '';
        setGscSiteUrl(gscSite.startsWith('http') ? gscSite : gscSite ? `https://${gscSite}` : '');
        setGa4PropertyId(data.integrations.ga4.property_id ?? '');
        if (tab === 'tasks') {
          const taskData = await fetchSeoClientTasks(access, customerId);
          setTasks(taskData);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Tải workspace thất bại');
      } finally {
        setLoading(false);
      }
    },
    [customerId, tab],
  );

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      await loadWorkspace(access);
    })();
  }, [ensureAuth, loadWorkspace]);

  useEffect(() => {
    const gscOk = searchParams.get('gsc_connected');
    const ga4Ok = searchParams.get('ga4_connected');
    const gscErr = searchParams.get('gsc_oauth_error');
    const ga4Err = searchParams.get('ga4_oauth_error');
    if (gscOk === '1') setMessage('GSC OAuth kết nối thành công.');
    if (ga4Ok === '1') setMessage('GA4 OAuth kết nối thành công.');
    if (gscErr) setError(`GSC OAuth: ${decodeURIComponent(gscErr)}`);
    if (ga4Err) setError(`GA4 OAuth: ${decodeURIComponent(ga4Err)}`);
  }, [searchParams]);

  const canConfigure = useMemo(() => canConfigureSeoSettings(user), [user]);

  function logout() {
    clearSession();
    router.push('/login');
  }

  function setTab(next: SeoClientTab) {
    router.replace(`/seo/clients/${customerId}?tab=${next}`);
  }

  async function saveSettings() {
    const access = getAccessToken();
    if (!access || !canConfigure) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const markets = marketsText
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (siteDrafts.length > 0) {
        const pending = siteDrafts.map((draft) => {
          const original = workspace?.sites.find((site) => site.id === draft.id);
          const domainChanged = Boolean(original && original.domain !== draft.domain.trim());
          const warning = seoDomainChangeWarning({
            domainChanged,
            gscConnected: Boolean(workspace?.integrations.gsc.connected),
            ga4Connected: Boolean(workspace?.integrations.ga4.connected),
          });
          return { draft, warning };
        });
        if (pending.some((row) => row.warning && !window.confirm(row.warning))) {
          setSaving(false);
          return;
        }
        for (const { draft, warning } of pending) {
          await updateSeoClientSite(access, customerId, draft.id, {
            project_name: draft.project_name.trim(),
            domain: draft.domain.trim(),
            industry: draft.industry.trim(),
            confirm_domain_change: Boolean(warning),
          });
        }
      }
      const domains = siteDrafts.length > 0
        ? siteDrafts.map((draft) => draft.domain.trim()).filter(Boolean)
        : domainsText
            .split(/[\n,]/)
            .map((s) => s.trim())
            .filter(Boolean);
      const out = await updateSeoClientSettings(access, customerId, {
        domains: siteDrafts.length > 0 ? undefined : domains,
        markets,
        industry: siteDrafts.length > 0 ? undefined : industry.trim(),
        contract_tier: contractTier,
        notes: notes.trim(),
      });
      await loadWorkspace(access);
      setWorkspace((prev) => (prev ? { ...prev, settings: out.settings } : prev));
      setMessage('Đã lưu cấu hình client.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu settings thất bại');
    } finally {
      setSaving(false);
    }
  }

  async function runSync(source: 'gsc' | 'ga4') {
    const access = getAccessToken();
    if (!access || !canConfigure) return;
    setSyncing(source);
    setMessage('');
    setError('');
    try {
      const out = await triggerSeoClientSync(access, customerId, source);
      setMessage(
        out.mode === 'queue'
          ? `Đã enqueue sync ${source.toUpperCase()} (job ${out.job_id ?? '—'}).`
          : `Sync ${source.toUpperCase()} — queue tắt (${out.error ?? 'none'}).`,
      );
      await loadWorkspace(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Trigger sync thất bại');
    } finally {
      setSyncing(null);
    }
  }

  async function connectOAuth(provider: 'gsc' | 'ga4') {
    const access = getAccessToken();
    if (!access || !canConfigure) return;
    setConnecting(provider);
    setError('');
    try {
      const out =
        provider === 'gsc'
          ? await fetchSeoGscOAuthUrl(access, customerId, gscSiteUrl.trim() || undefined)
          : await fetchSeoGa4OAuthUrl(access, customerId, ga4PropertyId.trim() || undefined);
      window.location.href = out.authorization_url;
    } catch (err) {
      setError(err instanceof Error ? err.message : `Kết nối ${provider.toUpperCase()} thất bại`);
      setConnecting(null);
    }
  }

  if (!user) {
    return (
      <SeoPageShell user={null} onLogout={logout} loading title="Hồ sơ dự án">
        <span />
      </SeoPageShell>
    );
  }

  const client = workspace?.client;

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      hideToolbar
      title="Hồ sơ dự án"
      breadcrumb={[
        { label: 'SEO / AEO', href: '/seo/hub' },
        { label: 'Hồ sơ & dữ liệu', href: '/seo/clients' },
        { label: formatSeoProjectLabel({ name: client?.customer_name, domain: primarySeoDomain(workspace?.settings.domains), customerId }) },
      ]}
    >
      <DetailPageLayout
        backHref="/seo/clients"
        backLabel="← Hồ sơ dự án"
        title={formatSeoProjectLabel({ name: client?.customer_name, domain: primarySeoDomain(workspace?.settings.domains), customerId })}
        subtitle={client?.customer_company ?? '—'}
      >
        <SeoClientWorkspaceNav
          customerId={customerId}
          activeTab={tab}
          onTabChange={setTab}
          domains={workspace?.settings.domains}
          markets={workspace?.settings.markets}
        />

        {error ? <p className="error">{error}</p> : null}
        {message ? <p className="muted">{message}</p> : null}

        {loading ? <p className="muted">Đang tải workspace…</p> : null}

        {!loading && tab === 'overview' && workspace ? (
          <div style={{ display: 'grid', gap: '1rem' }}>
            <div className="channel-hub-summary">
              <div className="summary-card">
                <p className="muted" style={{ margin: 0 }}>
                  Health
                </p>
                <strong>
                  {client?.health_score ?? '—'} · {seoStatusLabelVi(client?.health_tier)}
                </strong>
              </div>
              <div className="summary-card">
                <p className="muted" style={{ margin: 0 }}>
                  AEO coverage
                </p>
                <strong>{client?.aeo_coverage_pct ?? 0}%</strong>
              </div>
              <div className="summary-card">
                <p className="muted" style={{ margin: 0 }}>
                  GSC clicks (28d)
                </p>
                <strong>{String(workspace.gsc_totals?.clicks ?? '—')}</strong>
              </div>
              <div className="summary-card">
                <p className="muted" style={{ margin: 0 }}>
                  Critical issues
                </p>
                <strong>{client?.critical_issues ?? 0}</strong>
              </div>
            </div>

            <div className="page-card stack-gap">
            <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>Content delivery</h2>
            <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap' }}>
              <span>Đang viết: {workspace.content_delivery.in_writing ?? 0}</span>
              <span>Chờ duyệt: {workspace.content_delivery.in_review ?? 0}</span>
              <span>Quá hạn: {workspace.content_delivery.overdue ?? 0}</span>
              <span>Đã xuất bản: {workspace.content_delivery.published ?? 0}</span>
            </div>
          </div>

            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>Integrations</h2>
            <p style={{ margin: '0.25rem 0' }}>
              GSC: {workspace.integrations.gsc.connected ? seoStatusLabelVi('connected') : seoStatusLabelVi('disconnected')}{' '}
              {workspace.integrations.gsc.site_url ? `· ${workspace.integrations.gsc.site_url}` : ''}
            </p>
            <p style={{ margin: '0.25rem 0' }}>
              GA4: {workspace.integrations.ga4.connected ? seoStatusLabelVi('connected') : seoStatusLabelVi('disconnected')}{' '}
              {workspace.integrations.ga4.property_id ? `· ${workspace.integrations.ga4.property_id}` : ''}
            </p>
          </div>

          {workspace.sync_runs.length ? (
            <div className="page-card stack-gap">
              <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>Recent sync runs</h2>
              <div className="data-table-wrap">
                <table className="data-table">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Status</th>
                    <th>Rows</th>
                    <th>Started</th>
                  </tr>
                </thead>
                <tbody>
                  {workspace.sync_runs.map((run) => (
                    <tr key={run.id}>
                      <td>{run.source}</td>
                      <td>{seoStatusLabelVi(run.status)}</td>
                      <td>{run.rows_imported}</td>
                      <td>{run.started_at ? formatIctDateTime(run.started_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {!loading && tab === 'tasks' ? (
        <div className="page-card stack-gap">
          <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>
            Open tasks ({tasks?.open_count ?? 0})
          </h2>
          {!tasks?.service_tasks.length && !tasks?.technical_issues.length ? (
            <p className="muted">Không có task/issue mở.</p>
          ) : (
            <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
              {(tasks?.service_tasks ?? []).map((t) => (
                <li key={`svc-${t.task_id}`} style={{ marginBottom: '0.5rem' }}>
                  <Link href={t.url} className="nav-link">
                    [{t.stage}] {t.title}
                  </Link>
                  <span className="muted"> · {t.service_slug}</span>
                </li>
              ))}
              {(tasks?.technical_issues ?? []).map((t) => (
                <li key={`tech-${t.issue_id}`} style={{ marginBottom: '0.5rem' }}>
                  <Link href={t.url} className="nav-link">
                    {t.title}
                  </Link>
                  <span className="muted">
                    {' '}
                    · {t.severity} · {seoStatusLabelVi(t.status)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {!loading && tab === 'settings' && workspace ? (
        <div className="page-card stack-gap">
          <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>Client settings (S-04)</h2>
          {!canConfigure ? (
            <p className="muted">Bạn chỉ có quyền xem — cần cap crm_seo_aeo_settings.</p>
          ) : null}
          {siteDrafts.length > 0 ? (
            siteDrafts.map((draft, index) => (
              <div key={draft.id} className="page-card" style={{ marginBottom: '0.75rem' }}>
                <p className="muted" style={{ marginTop: 0 }}>Website {index + 1}</p>
                <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
                  Tên dự án
                  <input
                    value={draft.project_name}
                    onChange={(e) => setSiteDrafts((rows) => rows.map((row) => row.id === draft.id ? { ...row, project_name: e.target.value } : row))}
                    style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
                    disabled={!canConfigure}
                  />
                </label>
                <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
                  Domain
                  <input
                    value={draft.domain}
                    onChange={(e) => setSiteDrafts((rows) => rows.map((row) => row.id === draft.id ? { ...row, domain: e.target.value } : row))}
                    style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
                    disabled={!canConfigure}
                  />
                </label>
                <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
                  Ngành
                  <input
                    value={draft.industry}
                    onChange={(e) => setSiteDrafts((rows) => rows.map((row) => row.id === draft.id ? { ...row, industry: e.target.value } : row))}
                    style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
                    disabled={!canConfigure}
                  />
                </label>
              </div>
            ))
          ) : (
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            Domains (mỗi dòng hoặc dấu phẩy)
            <textarea
              value={domainsText}
              onChange={(e) => setDomainsText(e.target.value)}
              rows={3}
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          )}
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            Markets
            <input
              value={marketsText}
              onChange={(e) => setMarketsText(e.target.value)}
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          {siteDrafts.length === 0 ? (
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            Industry
            <input
              value={industry}
              onChange={(e) => setIndustry(e.target.value)}
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          ) : null}
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            Contract tier
            <select
              value={contractTier}
              onChange={(e) => setContractTier(e.target.value)}
              style={{ display: 'block', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            >
              <option value="standard">standard</option>
              <option value="premium">premium</option>
              <option value="enterprise">enterprise</option>
            </select>
          </label>
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            Notes
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            GSC site URL (Search Console property)
            <input
              value={gscSiteUrl}
              onChange={(e) => setGscSiteUrl(e.target.value)}
              placeholder="https://example.com/ hoặc sc-domain:example.com"
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          <label className="muted" style={{ display: 'block', marginBottom: '0.75rem' }}>
            GA4 property ID
            <input
              value={ga4PropertyId}
              onChange={(e) => setGa4PropertyId(e.target.value)}
              placeholder="123456789"
              style={{ display: 'block', width: '100%', marginTop: '0.35rem' }}
              disabled={!canConfigure}
            />
          </label>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canConfigure || connecting !== null}
              onClick={() => void connectOAuth('gsc')}
            >
              {connecting === 'gsc' ? 'Redirect GSC…' : 'Kết nối GSC (Google)'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canConfigure || connecting !== null}
              onClick={() => void connectOAuth('ga4')}
            >
              {connecting === 'ga4' ? 'Redirect GA4…' : 'Kết nối GA4 (Google)'}
            </button>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" disabled={!canConfigure || saving} onClick={() => void saveSettings()}>
              {saving ? 'Đang lưu…' : 'Lưu settings'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!canConfigure || syncing !== null}
              onClick={() => void runSync('gsc')}
            >
              {syncing === 'gsc' ? 'Sync GSC…' : 'Sync GSC'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!canConfigure || syncing !== null}
              onClick={() => void runSync('ga4')}
            >
              {syncing === 'ga4' ? 'Sync GA4…' : 'Sync GA4'}
            </button>
          </div>
        </div>
      ) : null}
      </DetailPageLayout>
    </SeoPageShell>
  );
}
