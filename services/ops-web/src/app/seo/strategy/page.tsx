'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  createSeoStrategyGoal,
  createSeoStrategyKpi,
  fetchSeoClients,
  fetchSeoOkrTree,
  refreshSeoStrategyKpis,
  updateSeoStrategyKpi,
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
import { canConfigureSeoSettings, canViewSeoStrategy, canWriteSeo } from '@/lib/seo/caps';
import {
  kpiMetricLabel,
  nextSeoCustomerSearch,
  pickSeoCustomerId,
  SEO_KPI_METRIC_OPTIONS,
  withSeoCustomerHref,
} from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel } from '@/lib/seo-uat-batch5-5';

type OkrGoal = Record<string, unknown> & {
  id: number;
  title?: string;
  description?: string;
  period?: string;
  status?: string;
  kpis?: Array<Record<string, unknown>>;
  initiatives?: Array<Record<string, unknown>>;
};

export default function SeoStrategyPage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Strategy OKR" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoStrategyContent />
    </Suspense>
  );
}

function SeoStrategyContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [goals, setGoals] = useState<OkrGoal[]>([]);
  const [unlinked, setUnlinked] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [showKpiForm, setShowKpiForm] = useState(false);
  const [editingKpiId, setEditingKpiId] = useState<number | null>(null);
  const [kpiGoalId, setKpiGoalId] = useState('');
  const [kpiLabel, setKpiLabel] = useState('');
  const [kpiKey, setKpiKey] = useState('');
  const [kpiTarget, setKpiTarget] = useState('');
  const [kpiCurrent, setKpiCurrent] = useState('');
  const [kpiUnit, setKpiUnit] = useState('');
  const [kpiPeriod, setKpiPeriod] = useState('');
  const [kpiDeadline, setKpiDeadline] = useState('');
  const [kpiBusy, setKpiBusy] = useState(false);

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
      if (!canViewSeoStrategy(me)) {
        setError('Không có quyền SEO Strategy');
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

  const loadOkr = useCallback(async (access: string, cid: number) => {
    setLoading(true);
    setError('');
    try {
      const out = await fetchSeoOkrTree(access, cid);
      setGoals(out.goals as OkrGoal[]);
      setUnlinked(out.unlinked_initiatives ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được OKR tree');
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
      await loadOkr(access, cid);
    })();
  }, [customerId, ensureAuth, loadOkr]);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  const canWrite = canWriteSeo(user);
  const canRefresh = canConfigureSeoSettings(user);

  async function handleAddGoal() {
    if (!canWrite || !customerId) return;
    const title = window.prompt('Tên goal (OKR)');
    if (!title?.trim()) return;
    const access = await ensureAuth();
    if (!access) return;
    try {
      await createSeoStrategyGoal(access, Number.parseInt(customerId, 10), { title: title.trim() });
      setToast(`Đã tạo goal "${title.trim()}"`);
      await loadOkr(access, Number.parseInt(customerId, 10));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tạo goal thất bại');
    }
  }

  async function handleRefreshKpis() {
    if (!canRefresh || !customerId) return;
    const access = await ensureAuth();
    if (!access) return;
    setRefreshBusy(true);
    try {
      const out = await refreshSeoStrategyKpis(access, Number.parseInt(customerId, 10));
      setToast(`Đã refresh ${out.updated} KPI`);
      await loadOkr(access, Number.parseInt(customerId, 10));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refresh KPI thất bại');
    } finally {
      setRefreshBusy(false);
    }
  }

  function resetKpiForm() {
    setShowKpiForm(false);
    setEditingKpiId(null);
    setKpiGoalId('');
    setKpiLabel('');
    setKpiKey('');
    setKpiTarget('');
    setKpiCurrent('');
    setKpiUnit('');
    setKpiPeriod('');
    setKpiDeadline('');
  }

  function startCreateKpi(goalId?: number) {
    resetKpiForm();
    setShowKpiForm(true);
    if (goalId) setKpiGoalId(String(goalId));
  }

  function startEditKpi(goalId: number, kpi: Record<string, unknown>) {
    setEditingKpiId(Number(kpi.id));
    setKpiGoalId(String(goalId));
    setKpiLabel(String(kpi.metric_label ?? ''));
    setKpiKey(String(kpi.metric_key ?? ''));
    setKpiTarget(kpi.target_value != null ? String(kpi.target_value) : '');
    setKpiCurrent(kpi.current_value != null ? String(kpi.current_value) : '');
    setKpiUnit(String(kpi.unit ?? ''));
    setKpiPeriod(String(kpi.period ?? ''));
    setKpiDeadline(kpi.deadline != null ? String(kpi.deadline).slice(0, 10) : '');
    setShowKpiForm(true);
  }

  async function handleSaveKpi() {
    if (!canWrite || !customerId || !kpiGoalId || !kpiLabel.trim()) return;
    const access = await ensureAuth();
    if (!access) return;
    setKpiBusy(true);
    setError('');
    try {
      const cid = Number.parseInt(customerId, 10);
      const body = {
        goal_id: Number.parseInt(kpiGoalId, 10),
        metric_label: kpiLabel.trim(),
        metric_key: kpiKey.trim() || undefined,
        target_value: kpiTarget.trim() ? Number(kpiTarget) : null,
        current_value: kpiCurrent.trim() ? Number(kpiCurrent) : null,
        unit: kpiUnit.trim(),
        period: kpiPeriod.trim(),
        deadline: kpiDeadline.trim() || null,
      };
      if (editingKpiId) {
        await updateSeoStrategyKpi(access, cid, editingKpiId, body);
        setToast(`Đã cập nhật KPI "${kpiLabel.trim()}"`);
      } else {
        await createSeoStrategyKpi(access, cid, body);
        setToast(`Đã tạo KPI "${kpiLabel.trim()}"`);
      }
      resetKpiForm();
      await loadOkr(access, cid);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu KPI thất bại');
    } finally {
      setKpiBusy(false);
    }
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Strategy OKR"
      subtitle="S-05 · Goals → KPIs → Initiatives"
      actions={
        <Link href={withSeoCustomerHref('/seo/reports', { customerId })} className="btn btn-sm btn-secondary">
          Báo cáo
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
            {canWrite && (
              <button type="button" className="btn btn-sm" onClick={() => void handleAddGoal()}>
                + Goal
              </button>
            )}
            {canWrite && goals.length > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => startCreateKpi()}>
                + KPI
              </button>
            )}
            {canRefresh && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={refreshBusy}
                onClick={() => void handleRefreshKpis()}
              >
                {refreshBusy ? 'Đang refresh…' : 'Refresh KPIs'}
              </button>
            )}
          </div>

        {error && <p className="error">{error}</p>}
        {toast && <p className="badge">{toast}</p>}

        {showKpiForm && canWrite ? (
          <div className="page-card stack-gap">
            <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>
              {editingKpiId ? 'Chỉnh sửa KPI' : 'Thêm KPI'}
            </h2>
            <div
              className="form-row"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                alignItems: 'end',
                gap: '1rem',
              }}
            >
              <label>
                Goal
                <select value={kpiGoalId} onChange={(e) => setKpiGoalId(e.target.value)}>
                  <option value="">— Chọn goal —</option>
                  {goals.map((g) => (
                    <option key={g.id} value={g.id}>
                      {String(g.title ?? `Goal #${g.id}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Chỉ số
                <select
                  value={SEO_KPI_METRIC_OPTIONS.some((item) => item.key === kpiKey) ? kpiKey : ''}
                  onChange={(e) => {
                    const next = e.target.value;
                    const known = SEO_KPI_METRIC_OPTIONS.find((item) => item.key === next);
                    setKpiKey(next);
                    if (known) {
                      setKpiLabel(known.label);
                      if (!kpiUnit) setKpiUnit(known.unit);
                    }
                  }}
                >
                  <option value="">— Chọn chỉ số —</option>
                  {SEO_KPI_METRIC_OPTIONS.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Tên KPI
                <input value={kpiLabel} onChange={(e) => setKpiLabel(e.target.value)} />
              </label>
              <label>
                Hiện tại
                <input value={kpiCurrent} onChange={(e) => setKpiCurrent(e.target.value)} type="number" />
              </label>
              <label>
                Mục tiêu
                <input value={kpiTarget} onChange={(e) => setKpiTarget(e.target.value)} type="number" />
              </label>
              <label>
                Đơn vị
                <input
                  value={kpiUnit}
                  onChange={(e) => setKpiUnit(e.target.value)}
                  placeholder="%"
                  style={{ width: '100%', minWidth: 0 }}
                />
              </label>
              <label>
                Kỳ đo
                <input value={kpiPeriod} onChange={(e) => setKpiPeriod(e.target.value)} placeholder="2026-Q4" />
              </label>
              <label>
                Hạn mục tiêu
                <input value={kpiDeadline} onChange={(e) => setKpiDeadline(e.target.value)} type="date" />
              </label>
              <button
                type="button"
                className="btn btn-sm"
                disabled={kpiBusy || !kpiGoalId || !kpiLabel.trim()}
                onClick={() => void handleSaveKpi()}
              >
                {kpiBusy ? 'Đang lưu…' : editingKpiId ? 'Cập nhật' : 'Tạo KPI'}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetKpiForm}>
                Hủy
              </button>
            </div>
          </div>
        ) : null}

        {!customerId ? (
          <p className="muted">Chọn dự án để xem cây OKR.</p>
        ) : loading ? (
          <p className="muted">Đang tải…</p>
        ) : goals.length === 0 && unlinked.length === 0 ? (
          <p className="muted">Chưa có goal — thêm goal hoặc seed initiatives.</p>
        ) : (
          <>
            {goals.map((goal) => (
              <div key={goal.id} className="page-card stack-gap">
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>
                  {String(goal.title ?? `Goal #${goal.id}`)}
                  {goal.period ? (
                    <span className="muted" style={{ fontWeight: 'normal', marginLeft: '0.5rem' }}>
                      · {String(goal.period)}
                    </span>
                  ) : null}
                </h2>
                {goal.description ? <p className="muted">{String(goal.description)}</p> : null}
                <p className="muted" style={{ fontSize: '0.85rem' }}>
                  Status: {String(goal.status ?? 'active')}
                </p>

                {(goal.kpis ?? []).length > 0 && (
                  <div className="data-table-wrap" style={{ marginBottom: '0.75rem' }}>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>KPI</th>
                          <th>Hiện tại</th>
                          <th>Mục tiêu</th>
                          <th style={{ minWidth: 72, whiteSpace: 'nowrap' }}>Đơn vị</th>
                          <th>Kỳ đo</th>
                          <th>Hạn</th>
                          {canWrite ? <th /> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {(goal.kpis ?? []).map((kpi, idx) => (
                          <tr key={String(kpi.id ?? idx)}>
                            <td>{kpiMetricLabel(String(kpi.metric_key ?? ''), String(kpi.metric_label ?? ''))}</td>
                            <td>{String(kpi.current_value ?? '—')}</td>
                            <td>{String(kpi.target_value ?? '—')}</td>
                            <td style={{ minWidth: 72, whiteSpace: 'nowrap' }}>{String(kpi.unit ?? '—')}</td>
                            <td>{String(kpi.period || '—')}</td>
                            <td>{kpi.deadline != null ? String(kpi.deadline).slice(0, 10) : '—'}</td>
                            {canWrite ? (
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => startEditKpi(goal.id, kpi)}
                                >
                                  Sửa
                                </button>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {canWrite && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ marginBottom: '0.75rem' }}
                    onClick={() => startCreateKpi(goal.id)}
                  >
                    + KPI cho goal này
                  </button>
                )}

                {(goal.initiatives ?? []).length > 0 && (
                  <>
                    <h3 style={{ fontSize: '0.95rem', margin: '0 0 0.5rem' }}>Initiatives</h3>
                    <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                      {(goal.initiatives ?? []).map((init, idx) => (
                        <li key={String(init.id ?? idx)} style={{ marginBottom: '0.35rem' }}>
                          <strong>{String(init.title ?? init.name ?? `Initiative #${init.id}`)}</strong>
                          {init.status ? (
                            <span className="muted"> · {String(init.status)}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            ))}

            {unlinked.length > 0 && (
              <div className="page-card stack-gap">
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Initiatives chưa gắn goal</h2>
                <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                  {unlinked.map((init, idx) => (
                    <li key={String(init.id ?? idx)} style={{ marginBottom: '0.35rem' }}>
                      {String(init.title ?? init.name ?? `Initiative #${init.id}`)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </SeoPageShell>
  );
}
