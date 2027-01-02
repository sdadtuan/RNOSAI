'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SeoPageShell } from '@/components/seo';
import {
  fetchSeoClients,
  fetchSeoContentPipeline,
  staffMe,
  staffRefresh,
  type SeoContentRow,
  type SeoHubClientRow,
  type SeoPipelineBoard,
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
import { canViewSeoContent, canWriteSeo } from '@/lib/seo/caps';
import { seoContentAuditDetailEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { ContentAuditTab } from '@/components/seo-report/ContentAuditTab';
import { ContentPeriodBar } from '@/components/seo-report/ContentPeriodBar';
import { withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoClientOptionLabel, seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';

function previousMonthValue(): string {
  const now = new Date(Date.now() + 7 * 3600_000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function canApproveContentPlan(user: StoredStaffUser | null): boolean {
  const code = (user?.position_code ?? '').trim().toLowerCase().replace(/\s+/g, '');
  return code === 'ceo' || code.startsWith('ceo-') || code.startsWith('ceo_') || code === 'mkl';
}

export default function SeoContentPipelinePage() {
  return (
    <Suspense
      fallback={
        <SeoPageShell user={null} onLogout={() => {}} title="Nội dung — Pipeline" loading>
          <span />
        </SeoPageShell>
      }
    >
      <SeoContentPipelineContent />
    </Suspense>
  );
}

const REVIEW_STATUSES = new Set([
  'seo_review',
  'aeo_review',
  'technical_review',
  'client_review',
]);

type PipelineView = 'all' | 'review' | 'refresh';

function SeoContentPipelineContent() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [view, setView] = useState<PipelineView>('all');
  const [board, setBoard] = useState<SeoPipelineBoard | null>(null);
  const highlightId = searchParams.get('highlight');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [period, setPeriod] = useState(previousMonthValue);
  const auditOn = seoContentAuditDetailEnabled();
  const auditTab = auditOn && searchParams.get('tab') === 'audit';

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
      if (!canViewSeoContent(me)) {
        setError('Không có quyền SEO Content');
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

  const loadBoard = useCallback(
    async (access: string, cid?: number) => {
      setLoading(true);
      setError('');
      try {
        const out = await fetchSeoContentPipeline(access, {
          customer_id: cid,
        });
        setBoard(out.board);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Không tải được pipeline');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const cid = searchParams.get('customer_id');
    if (cid) setCustomerId(cid);
    const nextPeriod = searchParams.get('period');
    if (nextPeriod && /^\d{4}-\d{2}$/.test(nextPeriod)) setPeriod(nextPeriod);
    const rawView = searchParams.get('view');
    if (rawView === 'review' || rawView === 'refresh') setView(rawView);
  }, [searchParams]);

  const filteredBoard = useMemo(() => {
    if (!board || view === 'all') return board;
    const reviewKeys = new Set(['seo_review', 'aeo_review', 'technical_review', 'client_review']);
    const columns = board.columns
      .map((col) => {
        const items =
          view === 'refresh'
            ? col.items.filter((item) => item.workflow_status === 'refresh_required')
            : col.items.filter((item) => REVIEW_STATUSES.has(item.workflow_status));
        return { ...col, items };
      })
      .filter((col) => (view === 'refresh' ? col.key === 'refresh' : reviewKeys.has(col.key)));
    return { ...board, columns };
  }, [board, view]);

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      const out = await fetchSeoClients(access);
      setClients(out.clients);
    })();
  }, [ensureAuth]);

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      setToken(access);
      if (auditTab) return;
      const cid = customerId ? Number.parseInt(customerId, 10) : undefined;
      await loadBoard(access, Number.isNaN(cid!) ? undefined : cid);
    })();
  }, [customerId, ensureAuth, loadBoard, auditTab]);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  function Card({ item }: { item: SeoContentRow }) {
    const overdue = item.due_date && new Date(item.due_date) < new Date();
    return (
      <Link href={`/seo/content/${item.id}`} className="card" style={{ display: 'block', marginBottom: '0.5rem', outline: highlightId === String(item.id) ? '2px solid #2563eb' : undefined }}>
        <strong>{item.title}</strong>
        <div className="muted" style={{ fontSize: '0.85rem' }}>
          #{item.id} · {seoStatusLabelVi(item.workflow_status)}
          {item.due_date ? ` · due ${item.due_date}` : ''}
        </div>
        {overdue && <span className="error" style={{ fontSize: '0.75rem' }}>Quá hạn</span>}
      </Link>
    );
  }

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      title="Nội dung — Pipeline"
      subtitle="Kanban 10 cột — research → brief → review → publish"
      actions={
        <Link href={withSeoCustomerHref('/seo/research', { customerId })} className="btn btn-sm btn-secondary">
          Research
        </Link>
      }
    >
      <div className="page-card stack-gap">
        {auditOn ? (
          <p className="sa-actions" data-sa="content-tabs">
            <Link className="btn btn-secondary sm" href={customerId ? `/seo/content?customer_id=${customerId}` : '/seo/content'}>Pipeline</Link>
            <Link className="btn btn-secondary sm" href={customerId ? `/seo/content?customer_id=${customerId}&tab=audit` : '/seo/content?tab=audit'}>Audit nội dung</Link>
          </p>
        ) : null}
        {auditTab ? (
          <>
            <label>
              Lọc dự án
              <select
                value={customerId}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomerId(next);
                  const qs = new URLSearchParams();
                  if (next) qs.set('customer_id', next);
                  qs.set('tab', 'audit');
                  if (period) qs.set('period', period);
                  router.replace(`/seo/content?${qs.toString()}`);
                }}
              >
                <option value="">Tất cả dự án</option>
                {clients.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {seoClientOptionLabel(c, clients)}
                  </option>
                ))}
              </select>
            </label>
            {token ? (
              <ContentAuditTab token={token} customerId={customerId} period={period} onPeriodChange={setPeriod} canWrite={canWriteSeo(user)} canApprove={canApproveContentPlan(user)} />
            ) : null}
          </>
        ) : (
        <>
        {auditOn && token ? (
          <ContentPeriodBar
            token={token}
            customerId={customerId}
            period={period}
            canWrite={canWriteSeo(user)}
            canApprove={canApproveContentPlan(user)}
            onPeriodChange={setPeriod}
          />
        ) : null}
        <div className="form-row" style={{ alignItems: 'end', gap: '1rem', flexWrap: 'wrap' }}>
            <label>
              Lọc dự án
              <select
                value={customerId}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomerId(next);
                  const qs = new URLSearchParams();
                  if (next) qs.set('customer_id', next);
                  if (view !== 'all') qs.set('view', view);
                  router.replace(`/seo/content${qs.toString() ? `?${qs.toString()}` : ''}`);
                }}
              >
                <option value="">Tất cả dự án</option>
                {clients.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {seoClientOptionLabel(c, clients)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              View
              <select
                value={view}
                onChange={(e) => {
                  const next = e.target.value as PipelineView;
                  setView(next);
                  const qs = new URLSearchParams();
                  if (customerId) qs.set('customer_id', customerId);
                  if (next !== 'all') qs.set('view', next);
                  router.replace(`/seo/content${qs.toString() ? `?${qs.toString()}` : ''}`);
                }}
              >
                <option value="all">Toàn bộ pipeline</option>
                <option value="review">Chỉ chờ duyệt</option>
                <option value="refresh">Cần làm mới</option>
              </select>
            </label>
          </div>

        {error && <p className="error">{error}</p>}
        {loading ? (
          <p className="muted">Đang tải pipeline…</p>
        ) : (
          <div
            style={{
              display: 'grid',
              gridAutoFlow: 'column',
              gridAutoColumns: 'minmax(220px, 1fr)',
              gap: '0.75rem',
              overflowX: 'auto',
              paddingBottom: '1rem',
            }}
          >
            {(filteredBoard?.columns ?? []).map((col) => (
              <div key={col.key} className="page-card stack-gap" style={{ minHeight: 320 }}>
                <h3 style={{ fontSize: '0.95rem', marginBottom: '0.5rem' }}>
                  {seoStatusLabelVi(col.key) !== col.key ? seoStatusLabelVi(col.key) : col.label} ({col.items.length})
                </h3>
                {col.items.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.85rem' }}>
                    Trống
                  </p>
                ) : (
                  col.items.map((item) => <Card key={item.id} item={item} />)
                )}
              </div>
            ))}
          </div>
        )}
        </>
        )}
      </div>
    </SeoPageShell>
  );
}
