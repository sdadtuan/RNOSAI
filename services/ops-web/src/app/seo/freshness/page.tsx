'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  fetchSeoClients,
  fetchSeoFreshnessQueue,
  rescoreSeoFreshness,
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
import { canViewSeoFreshness, canWriteSeo } from '@/lib/seo/caps';
import { nextSeoCustomerSearch, pickSeoCustomerId, withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel, seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';

export default function SeoFreshnessPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Freshness Queue" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoFreshnessContent />
    </Suspense>
  );
}

function SeoFreshnessContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [minPriority, setMinPriority] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) { router.replace('/login'); return null; }
    try {
      const me = await staffMe(access);
      setUser(me);
      if (!canViewSeoFreshness(me)) { setError('Không có quyền Freshness'); return null; }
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
      const out = await fetchSeoFreshnessQueue(access, cid, minPriority || undefined);
      setItems(out.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải freshness');
    } finally {
      setLoading(false);
    }
  }, [minPriority]);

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

  function logout() {
    clearSession();
    router.push('/login');
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Freshness Queue"
      subtitle="Decay scoring, refresh priority — port freshness.py"
      actions={
        <Link href={withSeoCustomerHref('/seo/content', { customerId })} className="btn btn-sm btn-secondary">
          Content pipeline
        </Link>
      }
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
          <label>
            Min priority
            <select value={minPriority} onChange={(e) => setMinPriority(e.target.value)} style={{ display: 'block', marginTop: 4 }}>
              <option value="">All</option>
              <option value="low">Low+</option>
              <option value="medium">Medium+</option>
              <option value="high">High+</option>
              <option value="urgent">Urgent</option>
            </select>
          </label>
          {canWriteSeo(user) && customerId && (
            <button type="button" disabled={busy} onClick={() => void (async () => {
              const access = await ensureAuth();
              if (!access) return;
              setBusy(true);
              try {
                const out = await rescoreSeoFreshness(access, Number(customerId));
                setToast(`Rescored ${out.scored} items`);
                await loadData(access, Number(customerId));
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Rescore failed');
              } finally { setBusy(false); }
            })()}>Rescore all</button>
          )}
        </div>

        {error && <p className="error">{error}</p>}
        {toast && <p className="muted">{toast}</p>}

        {loading ? <p className="muted">Đang tải…</p> : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Decay</th>
                  <th>Priority</th>
                  <th>Age (days)</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={String(item.id)}>
                    <td>
                      <Link href={`/seo/content/${String(item.content_id)}`}>{String(item.title)}</Link>
                    </td>
                    <td>{String(item.decay_score)}</td>
                    <td>{String(item.refresh_priority)}</td>
                    <td>{String(item.age_days)}</td>
                    <td>{seoStatusLabelVi(String(item.workflow_status))}</td>
                  </tr>
                ))}
                {!items.length && (
                  <tr>
                    <td colSpan={5} className="muted">
                      Queue trống — chạy rescore.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </SeoPageShell>
  );
}
