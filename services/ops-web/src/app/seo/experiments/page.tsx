'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  createSeoExperiment,
  fetchSeoClients,
  fetchSeoExperiments,
  fetchSeoExperimentsStatus,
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
import { canViewSeoExperiments, canWriteSeo } from '@/lib/seo/caps';
import { nextSeoCustomerSearch, pickSeoCustomerId } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';

export default function SeoExperimentsPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="SEO Experiments" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoExperimentsContent />
    </Suspense>
  );
}

function SeoExperimentsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [experiments, setExperiments] = useState<Array<Record<string, unknown>>>([]);
  const [title, setTitle] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) { router.replace('/login'); return null; }
    try {
      const me = await staffMe(access);
      setUser(me);
      if (!canViewSeoExperiments(me)) { setError('Experiments chưa bật hoặc không có quyền'); return null; }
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
      const status = await fetchSeoExperimentsStatus(access);
      setEnabled(status.enabled);
      if (!status.enabled) {
        setExperiments([]);
        return;
      }
      const out = await fetchSeoExperiments(access, cid);
      setExperiments(out.experiments);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải experiments');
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
      title="SEO Experiments"
      subtitle="Hypothesis testing — S-16 (PTT_SEO_EXPERIMENTS_ENABLED=1)"
    >
      <div className="page-card stack-gap">
        {!enabled && !loading && (
          <div className="page-card stack-gap">
            <p>
              Experiments disabled. Set <code>PTT_SEO_EXPERIMENTS_ENABLED=1</code> on API và{' '}
              <code>NEXT_PUBLIC_PTT_SEO_EXPERIMENTS_ENABLED=1</code> trên ops-web.
            </p>
          </div>
        )}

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
        </div>

        {enabled && canWriteSeo(user) && customerId && (
          <div style={{ display: 'flex', gap: '0.75rem' }}>
            <input placeholder="Experiment title" value={title} onChange={(e) => setTitle(e.target.value)} style={{ flex: 1 }} />
            <button type="button" disabled={!title.trim()} onClick={() => void (async () => {
              const access = await ensureAuth();
              if (!access) return;
              await createSeoExperiment(access, Number(customerId), { title: title.trim() });
              setTitle('');
              setToast('Experiment created');
              await loadData(access, Number(customerId));
            })()}>Create draft</button>
          </div>
        )}

        {error && <p className="error">{error}</p>}
        {toast && <p className="muted">{toast}</p>}

        {loading ? <p className="muted">Đang tải…</p> : enabled && (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {experiments.map((e) => (
                  <tr key={String(e.id)}>
                    <td>{String(e.title)}</td>
                    <td>{String(e.experiment_type)}</td>
                    <td>{String(e.status)}</td>
                    <td className="muted">{String(e.updated_at ?? '—')}</td>
                  </tr>
                ))}
                {!experiments.length && (
                  <tr>
                    <td colSpan={4} className="muted">
                      Chưa có experiment.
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
