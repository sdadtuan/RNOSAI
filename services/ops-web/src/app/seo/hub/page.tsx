'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import { SeoScoreMeter } from '@/components/SeoScoreMeter';
import { fetchSeoHub, staffMe, staffRefresh, type SeoHubResponse } from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';
import { canViewSeoHub } from '@/lib/seo/caps';
import { SeoGscTrendChart } from '@/lib/seo/charts';
import { seoTechnicalHref, withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';

function tierClass(tier: string): string {
  if (tier === 'good') return 'badge';
  if (tier === 'warn') return 'badge';
  return 'error';
}

export default function SeoHubPage() {
  const router = useRouter();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [hub, setHub] = useState<SeoHubResponse | null>(null);
  const [days, setDays] = useState(90);
  const [customerId, setCustomerId] = useState('');
  const [market, setMarket] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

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
      if (!canViewSeoHub(me)) {
        setError('Không có quyền SEO/AEO');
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

  const loadHub = useCallback(
    async (access: string) => {
      setLoading(true);
      setError('');
      try {
        const data = await fetchSeoHub(access, {
          days,
          market: market.trim() || undefined,
          customer_id: customerId ? Number.parseInt(customerId, 10) : undefined,
        });
        setHub(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Tải SEO hub thất bại');
      } finally {
        setLoading(false);
      }
    },
    [customerId, days, market],
  );

  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const cid = qs.get('customer_id');
    const nextDays = qs.get('days');
    if (cid) setCustomerId(cid);
    if (nextDays === '28' || nextDays === '90') setDays(Number(nextDays));
  }, []);

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      await loadHub(access);
    })();
  }, [ensureAuth, loadHub]);

  function logout() {
    clearSession();
    router.push('/login');
  }

  const summary = hub?.summary;

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="SEO / AEO Hub"
      subtitle="SEO/AEO Ops hub · Nest PG · Phase 1 B1"
      actions={
        <Link href="/seo/clients" className="btn btn-sm btn-secondary">
          Danh sách client
        </Link>
      }
    >
      <div className="page-card stack-gap">
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <label className="muted">
            Kỳ đo{' '}
            <select
              value={days}
              onChange={(e) => {
                const next = Number(e.target.value);
                setDays(next);
                const qs = new URLSearchParams();
                if (customerId) qs.set('customer_id', customerId);
                qs.set('days', String(next));
                router.replace(`/seo/hub?${qs.toString()}`);
              }}
              style={{ marginLeft: '0.35rem' }}
            >
              <option value={28}>28</option>
              <option value={90}>90</option>
            </select>
          </label>
          <label className="muted">
            Dự án{' '}
            <select
              value={customerId}
              onChange={(e) => {
                const next = e.target.value;
                setCustomerId(next);
                const qs = new URLSearchParams();
                if (next) qs.set('customer_id', next);
                qs.set('days', String(days));
                router.replace(`/seo/hub?${qs.toString()}`);
              }}
              style={{ marginLeft: '0.35rem' }}
            >
              <option value="">Tất cả dự án</option>
              {(hub?.clients ?? []).map((c) => (
                <option key={c.customer_id} value={String(c.customer_id)}>
                  {seoClientOptionLabel(c, hub?.clients ?? [])}
                </option>
              ))}
            </select>
          </label>
          <label className="muted">
            Thị trường{' '}
            <select value={market} onChange={(e) => setMarket(e.target.value)} style={{ marginLeft: '0.35rem' }}>
              <option value="">Tất cả</option>
              <option value="VN">VN</option>
              <option value="US">US</option>
            </select>
          </label>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => {
              const access = getAccessToken();
              if (access) void loadHub(access);
            }}
          >
            Làm mới
          </button>
        </div>

        {error ? <p className="error">{error}</p> : null}
        {loading ? <p className="muted">Đang tải…</p> : null}

        {summary && summary.failed_sync_runs > 0 ? (
          <div className="page-card stack-gap" style={{ borderLeft: '4px solid #c0392b' }}>
            <strong>Sync banner:</strong> {summary.failed_sync_runs} sync run thất bại trong 7 ngày qua.{' '}
            <Link href="/seo/clients" className="nav-link">
              Kiểm tra client settings
            </Link>
          </div>
        ) : null}

        {hub?.executive?.content_delivery ? (
          <div className="page-card stack-gap">
            <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Content delivery</h2>
            <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap' }}>
              <Link href={withSeoCustomerHref('/seo/content', { customerId })} className="nav-link">
                Đang viết: {hub.executive.content_delivery.in_writing ?? 0}
              </Link>
              <Link href={withSeoCustomerHref('/seo/content?view=review', { customerId })} className="nav-link">
                Chờ duyệt: {hub.executive.content_delivery.in_review ?? 0}
              </Link>
              <Link href={withSeoCustomerHref('/seo/content?view=refresh', { customerId })} className="nav-link">
                Quá hạn: {hub.executive.content_delivery.overdue ?? 0}
              </Link>
              <Link href={withSeoCustomerHref('/seo/content', { customerId })} className="nav-link">
                Đã xuất bản: {hub.executive.content_delivery.published ?? 0}
              </Link>
            </div>
          </div>
        ) : null}

        {summary ? (
          <div className="channel-hub-summary">
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                Clients
              </p>
              <strong>{summary.seo_clients}</strong>
            </div>
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                AEO coverage
              </p>
              <strong>{summary.aeo_coverage_pct}%</strong>
            </div>
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                Critical issues (severity critical, chưa đóng)
              </p>
              <Link href={seoTechnicalHref(customerId)} className="nav-link">
                <strong>{summary.critical_issues}</strong>
              </Link>
            </div>
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                Organic growth
              </p>
              <strong>{summary.organic_growth_pct}%</strong>
            </div>
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                GSC clicks (28d)
              </p>
              <strong>{String(hub?.executive?.gsc_totals?.clicks ?? '—')}</strong>
            </div>
            <div className="summary-card">
              <p className="muted" style={{ margin: 0 }}>
                Publish SLA
              </p>
              <strong>{summary.publish_sla_pct}%</strong>
            </div>
          </div>
        ) : null}

        <div className="page-card stack-gap">
          <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>GSC trend</h2>
          <SeoGscTrendChart points={hub?.executive?.gsc_trend ?? []} days={days} />
        </div>

        {(hub?.executive?.critical_issues?.length ?? 0) > 0 ? (
          <div className="page-card stack-gap">
            <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Critical issues</h2>
            <p className="muted">Critical issues = lỗi kỹ thuật severity=critical chưa đóng. Open alerts = seo_alerts status=open.</p>
            <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
              {hub!.executive!.critical_issues!.map((issue) => (
                <li key={issue.id} style={{ marginBottom: '0.35rem' }}>
                  <Link
                    href={seoTechnicalHref(issue.customer_id)}
                    className="nav-link"
                  >
                    {issue.issue_type || 'issue'}
                  </Link>
                  <span className="muted">
                    {' '}
                    · {issue.customer_name || `#${issue.customer_id}`} · {issue.url.slice(0, 60)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {hub?.alerts?.length ? (
          <div className="page-card stack-gap">
            <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Alerts</h2>
            <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
              {hub.alerts.map((alert) => (
                <li key={alert.message} style={{ marginBottom: '0.5rem' }}>
                  <span className={alert.severity === 'danger' ? 'error' : 'muted'}>{alert.message}</span>{' '}
                  <Link href={withSeoCustomerHref(alert.link.replace('/crm/seo', '/seo'), { customerId: String(alert.customer_id ?? customerId) })} className="nav-link">
                    {alert.link_label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="page-card stack-gap">
          <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Tổng quan dự án</h2>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Dự án</th>
                  <th>AEO</th>
                  <th>Lỗi nghiêm trọng</th>
                  <th>Sức khoẻ</th>
                </tr>
              </thead>
              <tbody>
                {(hub?.clients ?? []).map((c) => (
                  <tr key={c.customer_id}>
                    <td>
                      <Link href={`/seo/clients/${c.customer_id}`} className="nav-link">
                        {seoClientOptionLabel(c, hub?.clients ?? [])}
                      </Link>
                    </td>
                    <td>
                      <Link href={`/seo/aeo?customer_id=${c.customer_id}`} className="nav-link">
                        {c.aeo_coverage_pct}% ({c.aeo_visible}/{c.aeo_queries})
                      </Link>
                    </td>
                    <td>
                      <Link href={`/seo/technical?customer_id=${c.customer_id}`} className="nav-link">
                        {c.critical_issues}
                      </Link>
                    </td>
                    <td>
                      <Link
                        href={`/seo/clients/${c.customer_id}`}
                        className="nav-link"
                        style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}
                      >
                        <SeoScoreMeter value={c.health_score} label={`Sức khoẻ ${c.customer_name}`} />
                        <span className={tierClass(c.health_tier)}>{c.health_tier}</span>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!loading && (hub?.clients?.length ?? 0) === 0 ? (
              <p className="muted">Chưa có client SEO trong PG — seed seo_client_settings hoặc pilot map.</p>
            ) : null}
          </div>
        </div>
      </div>
    </SeoPageShell>
  );
}
