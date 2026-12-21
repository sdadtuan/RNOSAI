'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CrmDeliveryPageShell } from '@/components/crm/CrmDeliveryPageShell';
import {
  createMarketingPlan,
  fetchMarketingPlans,
  staffMe,
  staffRefresh,
  type MarketingPlanRow,
} from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  hasCap,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';

type KindFilter = 'all' | 'official' | 'preliminary';

function parseKind(raw: string | null): KindFilter {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'official' || v === 'preliminary') return v;
  return 'all';
}

function CrmMarketingPlanPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const kind = parseKind(searchParams.get('kind'));
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [rows, setRows] = useState<MarketingPlanRow[]>([]);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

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
      if (!hasCap(me, 'crm_board', 'view')) {
        setError('Không có quyền xem kế hoạch marketing');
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

  const load = useCallback(
    async (access: string) => {
      const data = await fetchMarketingPlans(access, {
        q: query || undefined,
        kind: kind === 'all' ? undefined : kind,
      });
      setRows(data);
    },
    [query, kind],
  );

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      setLoading(true);
      setError('');
      try {
        await load(access);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Tải kế hoạch thất bại');
      } finally {
        setLoading(false);
      }
    })();
  }, [ensureAuth, load]);

  async function onCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !newName.trim()) return;
    const access = getAccessToken();
    if (!access) return;
    setSaving(true);
    setError('');
    try {
      await createMarketingPlan(access, { name: newName.trim() });
      setNewName('');
      await load(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tạo kế hoạch thất bại');
    } finally {
      setSaving(false);
    }
  }

  function logout() {
    clearSession();
    router.push('/login');
  }

  function setKind(next: KindFilter) {
    const params = new URLSearchParams(searchParams.toString());
    if (next === 'all') params.delete('kind');
    else params.set('kind', next);
    const qs = params.toString();
    router.replace(qs ? `/crm/marketing-plan?${qs}` : '/crm/marketing-plan');
  }

  const filters = useMemo(
    () =>
      [
        { id: 'all' as const, label: 'Tất cả' },
        { id: 'official' as const, label: 'Theo Lead (chính thức)' },
        { id: 'preliminary' as const, label: 'Sơ bộ' },
      ],
    [],
  );

  if (!user) {
    return (
      <CrmDeliveryPageShell user={null} onLogout={logout} title="Kế hoạch Marketing" loading>
        <span />
      </CrmDeliveryPageShell>
    );
  }

  return (
    <CrmDeliveryPageShell user={user} onLogout={logout} title="Kế hoạch Marketing">
      <div className="page-card stack-gap">
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`btn btn-sm${kind === f.id ? '' : ' btn-secondary'}`}
              onClick={() => setKind(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(q.trim());
          }}
          style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}
        >
          <input
            className="kpi-input"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Tìm tên / mã / Lead…"
            style={{ flex: 1, minWidth: 180 }}
          />
          <button type="submit" className="btn btn-sm">
            Tìm
          </button>
        </form>
        {loading ? <p className="muted">Đang tải…</p> : null}
        {error ? <p className="error">{error}</p> : null}
        {rows.length === 0 && !loading ? <p className="muted">Chưa có kế hoạch.</p> : null}
        <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
          {rows.map((p) => {
            const official = p.plan_kind === 'official';
            const preliminary = p.plan_kind === 'preliminary';
            return (
              <li key={p.id} style={{ marginBottom: '0.45rem' }}>
                <Link href={`/crm/marketing-plan/${p.id}`} className="nav-link">
                  #{p.id} · {p.name}
                </Link>{' '}
                <span className="muted">
                  {official
                    ? p.mp_workflow_label || p.status
                    : p.status_label || p.status}
                  {official && p.sections_total
                    ? ` · ${p.sections_done ?? 0}/${p.sections_total} mục`
                    : p.milestone_total != null
                      ? ` · MS ${p.milestone_done ?? 0}/${p.milestone_total}`
                      : ''}
                  {p.lead_name ? ` · Lead: ${p.lead_name}` : p.lead_id ? ` · Lead #${p.lead_id}` : ''}
                  {official && p.am_name ? ` · AM: ${p.am_name}` : ''}
                  {p.owner_name ? ` · ${p.owner_name}` : ''}
                  {preliminary ? ' · Sơ bộ' : ''}
                  {!official && !preliminary && p.fiscal_year ? ` · FY${p.fiscal_year}` : ''}
                </span>
              </li>
            );
          })}
        </ul>
        {hasCap(user, 'crm_board', 'edit') && kind !== 'official' && kind !== 'preliminary' ? (
          <form onSubmit={(e) => void onCreate(e)} style={{ display: 'flex', gap: '0.5rem' }}>
            <input
              className="kpi-input"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Tên kế hoạch mới"
              disabled={saving}
              style={{ flex: 1 }}
            />
            <button type="submit" className="btn btn-secondary btn-sm" disabled={saving || !newName.trim()}>
              + Tạo
            </button>
          </form>
        ) : null}
      </div>
    </CrmDeliveryPageShell>
  );
}


export default function CrmMarketingPlanPage() {
  return (
    <Suspense fallback={<p className="muted">Đang tải…</p>}>
      <CrmMarketingPlanPageInner />
    </Suspense>
  );
}
