'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  activateExecution,
  addExecutionBudgetEntry,
  addExecutionKpi,
  createExecutionException,
  createExecutionSubmission,
  decideExecutionException,
  deleteExecutionBudgetEntry,
  deleteExecutionKpi,
  downloadExecutionReportCsv,
  downloadExecutionSubmissionFile,
  fetchExecutionBundle,
  fmtDate,
  fmtDateTime,
  fmtShortVnd,
  fmtVnd,
  formatViInput,
  parseViAmount,
  patchExecutionKpi,
  patchExecutionTask,
  reviewExecutionSubmission,
  syncExecutionFromPlan,
  workloadTone,
  type MxBundle,
  type MxItem,
  type MxTask,
} from '@/lib/crm/execution-api';
import { AdsTab, CalendarTab, CrmTab, ProductionTab, type MxRun } from './ExecutionItemTabs';
import { GroupedBlocks } from './execution-groups';
import { Empty, ExecutionCards, Panel, Pill, PlanLink, SlaPill, Stat, Timeline, initials } from './mx-ui';
import './execution-workspace.css';

type Mode = 'view' | 'input' | 'review';
const TABS: Array<{ id: string; num: string; label: string; mode: Mode }> = [
  { id: 'overview', num: '01', label: 'Tổng quan', mode: 'view' },
  { id: 'work', num: '02', label: 'Quản lý công việc', mode: 'input' },
  { id: 'team', num: '03', label: 'Nhân sự & Tải việc', mode: 'view' },
  { id: 'content', num: '04', label: 'Sản xuất nội dung', mode: 'input' },
  { id: 'media', num: '05', label: 'Media / Video', mode: 'input' },
  { id: 'calendar', num: '06', label: 'Lịch đăng', mode: 'input' },
  { id: 'ads', num: '07', label: 'Chạy quảng cáo', mode: 'input' },
  { id: 'crm', num: '08', label: 'CRM & Chuyển đổi', mode: 'input' },
  { id: 'approvals', num: '09', label: 'Trung tâm phê duyệt', mode: 'review' },
  { id: 'budget', num: '10', label: 'Ngân sách', mode: 'input' },
  { id: 'kpi', num: '11', label: 'KPI', mode: 'input' },
  { id: 'report', num: '12', label: 'Báo cáo', mode: 'view' },
];
const MODE_LABEL: Record<Mode, string> = { view: 'Chỉ xem', input: 'Nhập liệu', review: 'Kiểm duyệt' };
const OPTIONAL_TABS = new Set(['content', 'media', 'calendar', 'ads', 'crm']);

function tabVisible(id: string, b: MxBundle): boolean {
  if (!OPTIONAL_TABS.has(id)) return true;
  const modules = b.modules;
  if (modules && id in modules) return Boolean(modules[id as keyof typeof modules]);
  if (id === 'media') return b.items.media.length > 0;
  if (id === 'content') return b.items.content.length > 0;
  if (id === 'calendar') return b.items.content.length + b.items.media.length > 0;
  if (id === 'ads') return b.items.ads.length > 0;
  if (id === 'crm') return b.items.crm.length > 0;
  return true;
}

function taskPerson(t: MxTask): string {
  if (t.assignee_name) return t.assignee_name;
  return t.from_marketing_plan ? 'Chưa giao trong Marketing Plan' : 'Chưa giao';
}

/** AI task live state: 'running' = AI is working on it now, 'queued' = AI will pick it up automatically. */
function aiRunState(t: MxTask): 'running' | 'queued' | null {
  if (t.assignee_is_ai !== true) return null;
  if ((t.blocker ?? '').trim()) return null;
  if (t.status === 'DANG_THUC_HIEN') return 'running';
  if (t.status === 'CHO_NHAN' || t.status === 'CAN_SUA') return 'queued';
  return null;
}

function AiLiveBadge({ state }: { state: 'running' | 'queued' }) {
  return state === 'running' ? (
    <span className="mxw-ai mxw-ai--run" role="status">
      <span className="mxw-ai__dot" aria-hidden />
      AI đang chạy...
    </span>
  ) : (
    <span className="mxw-ai mxw-ai--queue" role="status">
      <span className="mxw-ai__dot" aria-hidden />
      Đang chờ AI xử lý...
    </span>
  );
}

function AiLiveBanner({ tasks }: { tasks: MxTask[] }) {
  const running = tasks.filter((t) => aiRunState(t) === 'running');
  const queued = tasks.filter((t) => aiRunState(t) === 'queued');
  if (!running.length && !queued.length) return null;
  return (
    <div className="mxw-ai-bar" role="status" aria-live="polite" data-testid="ai-live-banner">
      {running.length ? (
        <span className="mxw-ai mxw-ai--run">
          <span className="mxw-ai__dot" aria-hidden />
          AI đang chạy...
        </span>
      ) : (
        <span className="mxw-ai mxw-ai--queue">
          <span className="mxw-ai__dot" aria-hidden />
          Đang chờ AI xử lý...
        </span>
      )}
      <span className="mxw-ai-bar__text">
        {running.length ? (
          <>
            AI đang xử lý: <b>{running.map((t) => t.title).join(' · ')}</b>
            {queued.length ? <span className="mxw-ai-bar__sub"> · {queued.length} việc đang chờ</span> : null}
          </>
        ) : (
          <>Có <b>{queued.length}</b> công việc đang chờ AI xử lý</>
        )}
      </span>
    </div>
  );
}

const TASK_STATUS_LABEL: Record<string, string> = {
  CHO_NHAN: 'Chờ nhận',
  DANG_THUC_HIEN: 'Đang làm',
  CHO_NGHIEM_THU: 'Chờ duyệt',
  CAN_SUA: 'Cần sửa',
  HOAN_THANH: 'Hoàn thành',
  HUY: 'Đã hủy',
};

/** Options the viewer may set. Null means show the status as plain text. */
function taskStatusOptions(status: string, canReview: boolean): string[] | null {
  if (status === 'CHO_NHAN') return null;
  if ((status === 'HOAN_THANH' || status === 'HUY') && !canReview) return null;
  const options = ['DANG_THUC_HIEN', 'CHO_NGHIEM_THU'];
  if (canReview) options.push('CAN_SUA', 'HOAN_THANH');
  if (!options.includes(status)) options.unshift(status);
  return options;
}

function approvedAdjust(b: MxBundle, taskId: number, kind: 'staff' | 'deadline'): boolean {
  return b.exceptions.some((e) => e.task_id === taskId && e.status === 'approved' && e.kind === kind);
}

function todayYmd(): string {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function txt(v: unknown): string {
  return v == null ? '' : String(v);
}

export function ExecutionWorkspace({ token, leadId, initialTab }: { token: string; leadId: number; initialTab?: string }) {
  const [bundle, setBundle] = useState<MxBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncWarn, setSyncWarn] = useState<string[]>([]);
  const [tab, setTab] = useState(initialTab && TABS.some((t) => t.id === initialTab) ? initialTab : 'overview');
  const [submitFor, setSubmitFor] = useState<{ item?: MxItem; task?: MxTask } | null>(null);
  const [exceptionFor, setExceptionFor] = useState<MxTask | null>(null);
  const [workFocus, setWorkFocus] = useState('');

  const load = useCallback(async () => {
    try {
      setBundle(await fetchExecutionBundle(token, leadId));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Không tải được Không gian Triển khai');
    } finally {
      setLoading(false);
    }
  }, [token, leadId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live refresh while AI still has work on this lead (running or queued), so status changes show without F5.
  const aiLive = Boolean(
    bundle?.tasks.some((t) => {
      const st = aiRunState(t);
      return st === 'running' || st === 'queued';
    }),
  );
  useEffect(() => {
    if (!aiLive) return;
    let stopped = false;
    let inFlight = false;
    const tick = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const next = await fetchExecutionBundle(token, leadId);
        if (!stopped) setBundle(next);
      } catch {
        /* silent: keep the last good data */
      } finally {
        inFlight = false;
      }
    };
    const id = window.setInterval(() => void tick(), 5000);
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [aiLive, token, leadId]);

  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(''), 3500);
    return () => clearTimeout(t);
  }, [msg]);

  useEffect(() => {
    if (!bundle || tabVisible(tab, bundle)) return;
    setTab('overview');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'overview');
      window.history.replaceState(null, '', url.toString());
    }
  }, [bundle, tab]);

  const run: MxRun = useCallback(async (fn, okMsg) => {
    setError('');
    try {
      const next = await fn();
      setBundle(next);
      if (okMsg) setMsg(okMsg);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Thao tác thất bại');
      return false;
    }
  }, []);

  function goTab(id: string) {
    setTab(id);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', id);
      window.history.replaceState(null, '', url.toString());
    }
  }

  if (loading) return <div className="mxw mxw-page"><p className="mxw-note">Đang tải Không gian Triển khai…</p></div>;
  if (!bundle) {
    return (
      <div className="mxw mxw-page">
        <p className="mxw-msg mxw-msg--err">{error || 'Không có dữ liệu'}</p>
      </div>
    );
  }

  const b = bundle;
  const pendingSubs = b.submissions.filter((s) => s.status === 'pending').length;
  const pendingEx = b.exceptions.filter((e) => e.status === 'pending').length;
  const counts: Record<string, number> = {
    approvals: pendingSubs + pendingEx,
    work: b.task_stats.qua_han,
  };

  return (
    <div className="mxw mxw-page" data-testid="execution-workspace">
      <header className="mxw-head">
        <div style={{ minWidth: 0 }}>
          <div className="mxw-head__kicker">Không gian Triển khai</div>
          <h1 className="mxw-head__title">{b.lead.name}</h1>
          <div className="mxw-head__meta">
            <span>
              Dự án <b>{b.activation?.project_code || `PTT-L${b.lead.id}`}</b>
            </span>
            <span>
              Hợp đồng <b>{b.contract?.code ?? 'Chưa có'}</b>
            </span>
            <span>
              Chu kỳ{' '}
              <b>
                {b.activation?.cycle_start || b.contract?.starts_on ? fmtDate(b.activation?.cycle_start ?? b.contract?.starts_on) : 'Chưa có dữ liệu'}
                {b.activation?.cycle_end || b.contract?.ends_on ? ` → ${fmtDate(b.activation?.cycle_end ?? b.contract?.ends_on)}` : ''}
              </b>
            </span>
            {b.activation?.leader_name ? (
              <span>
                Leader <b>{b.activation.leader_name}</b>
              </span>
            ) : null}
            {b.plan ? (
              <Pill tone={b.plan.workflow_status === 'approved' ? 'done' : 'muted'}>
                MP {b.plan.version_label} · {b.plan.workflow_label}
              </Pill>
            ) : null}
          </div>
        </div>
        <div className="mxw-head__actions">
          {b.state === 'active' && b.viewer.can_review && b.plan ? (
            <button
              type="button"
              className="mxw-btn"
              disabled={syncing}
              onClick={async () => {
                setSyncing(true);
                setError('');
                setSyncWarn([]);
                try {
                  const res = await syncExecutionFromPlan(token, leadId);
                  setBundle(res.bundle);
                  setMsg(
                    res.added_count > 0
                      ? `Đã đồng bộ thêm ${res.added_count} việc mới từ Marketing Plan.`
                      : 'Không có việc mới nào cần thêm từ Marketing Plan.',
                  );
                  if (res.removed_from_plan.length > 0) {
                    setSyncWarn(
                      res.removed_from_plan.map(
                        (r) => `${r.title} (${r.status}) — đã bị xóa khỏi Marketing Plan 07 nhưng vẫn giữ lại để không mất dữ liệu.`,
                      ),
                    );
                  }
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Đồng bộ từ Plan thất bại');
                } finally {
                  setSyncing(false);
                }
              }}
            >
              {syncing ? 'Đang đồng bộ…' : 'Đồng bộ lại từ Plan'}
            </button>
          ) : null}
          <Link className="mxw-btn" href={`/crm/leads/${b.lead.id}`}>
            ← Về hồ sơ Lead
          </Link>
          {b.plan ? (
            <Link className="mxw-btn" href={b.plan.href}>
              Xem Marketing Plan
            </Link>
          ) : null}
        </div>
      </header>

      {error ? <p className="mxw-msg mxw-msg--err" style={{ marginTop: 12 }}>{error}</p> : null}
      {msg ? <p className="mxw-msg mxw-msg--ok" style={{ marginTop: 12 }}>{msg}</p> : null}
      {syncWarn.length > 0 ? (
        <div className="mxw-msg mxw-msg--err" style={{ marginTop: 8 }}>
          <strong>Cảnh báo hạng mục đã xóa trên Plan 07:</strong>
          <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
            {syncWarn.map((w, idx) => <li key={idx}>{w}</li>)}
          </ul>
        </div>
      ) : null}

      {b.state === 'active' ? <AiLiveBanner tasks={b.tasks} /> : null}

      {b.state !== 'active' ? (
        <NotActive bundle={b} token={token} onActivated={() => void load()} />
      ) : (
        <div className="mxw-layout">
          <nav className="mxw-nav" aria-label="Tab Triển khai">
            <div className="mxw-nav__label">Phân hệ</div>
            {TABS.filter((t) => tabVisible(t.id, b)).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`mxw-nav__item${tab === t.id ? ' is-active' : ''}`}
                onClick={() => goTab(t.id)}
                data-tab={t.id}
              >
                <span className="mxw-nav__num">{t.num}</span>
                <span className="mxw-nav__name">
                  {t.label}
                  {counts[t.id] ? <span className="mxw-nav__count">{counts[t.id]}</span> : null}
                </span>
                <span className={`mxw-nav__mode mxw-nav__mode--${t.mode}`}>{MODE_LABEL[t.mode]}</span>
              </button>
            ))}
          </nav>
          <div className="mxw-main">
            {tab === 'overview' ? (
              <OverviewTab b={b} goTab={goTab} onWork={(code) => { setWorkFocus(code); goTab('work'); }} />
            ) : null}
            {tab === 'work' ? (
              <WorkTab b={b} token={token} run={run} focusGroup={workFocus} onSubmit={(task) => setSubmitFor({ task })} onException={setExceptionFor} />
            ) : null}
            {tab === 'team' ? <TeamTab b={b} /> : null}
            {tab === 'content' ? <ProductionTab kind="content" bundle={b} token={token} run={run} onSubmitFor={(item) => setSubmitFor({ item })} onException={setExceptionFor} /> : null}
            {tab === 'media' ? <ProductionTab kind="media" bundle={b} token={token} run={run} onSubmitFor={(item) => setSubmitFor({ item })} onException={setExceptionFor} /> : null}
            {tab === 'calendar' ? <CalendarTab bundle={b} token={token} run={run} onSubmitFor={(item) => setSubmitFor({ item })} /> : null}
            {tab === 'ads' ? <AdsTab bundle={b} token={token} run={run} onSubmitFor={(item) => setSubmitFor({ item })} onException={setExceptionFor} /> : null}
            {tab === 'crm' ? <CrmTab bundle={b} token={token} run={run} onSubmitFor={(item) => setSubmitFor({ item })} onException={setExceptionFor} /> : null}
            {tab === 'approvals' ? <ApprovalsTab b={b} token={token} run={run} onNew={() => setSubmitFor({})} /> : null}
            {tab === 'budget' ? <BudgetTab b={b} token={token} run={run} /> : null}
            {tab === 'kpi' ? <KpiTab b={b} token={token} run={run} /> : null}
            {tab === 'report' ? <ReportTab b={b} token={token} onError={setError} /> : null}
          </div>
        </div>
      )}

      {submitFor ? (
        <SubmitModal
          b={b}
          token={token}
          preset={submitFor}
          onClose={() => setSubmitFor(null)}
          run={run}
        />
      ) : null}
      {exceptionFor ? <ExceptionModal b={b} token={token} task={exceptionFor} run={run} onClose={() => setExceptionFor(null)} /> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Not active                                                          */
/* ------------------------------------------------------------------ */

function NotActive({ bundle: b, token, onActivated }: { bundle: MxBundle; token: string; onActivated: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  async function activate() {
    if (!window.confirm('Bấm Triển Khai: tạo đầu việc từ mục 07 của Marketing Plan đã duyệt và thông báo nhân sự. Tiếp tục?')) return;
    setBusy(true);
    setErr('');
    try {
      await activateExecution(token, b.lead.id);
      onActivated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Không kích hoạt được');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mxw-main" style={{ marginTop: 16 }}>
      <Panel title="Tiến trình">
        <Timeline steps={b.timeline} />
      </Panel>
      {err ? <p className="mxw-msg mxw-msg--err">{err}</p> : null}
      {b.state === 'ready' ? (
        <div className="mxw-ready">
          <div className="mxw-ready__body">
            <span className="mxw-ready__icon" aria-hidden>✓</span>
            <div>
              <p className="mxw-ready__title">Marketing Plan đã duyệt — sẵn sàng Triển Khai</p>
              <p className="mxw-ready__text">
                {b.viewer.can_activate ? 'Bấm Triển Khai để tạo đầu việc và mở 12 phân hệ.' : 'Đang chờ Marketing Leader bấm Triển Khai.'}
              </p>
            </div>
          </div>
          {b.viewer.can_activate ? (
            <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--lg" disabled={busy} onClick={() => void activate()}>
              {busy ? 'Đang kích hoạt…' : 'Triển Khai'}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="mxw-quiet">
          <span aria-hidden>⏳</span>
          <span>
            {b.state === 'legacy'
              ? 'Lead này theo quy trình triển khai cũ (không có cổng Marketing Plan). Tiếp tục quản lý đầu việc trong hồ sơ Lead, bước 7.'
              : b.state === 'no_plan'
                ? 'Lead chưa có Marketing Plan chính thức.'
                : `Marketing Plan chưa được CEO duyệt (hiện tại: ${b.plan?.workflow_label ?? '—'}).`}
          </span>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 01 Overview                                                         */
/* ------------------------------------------------------------------ */

function OverviewTab({ b, goTab, onWork }: { b: MxBundle; goTab: (id: string) => void; onWork: (group: string) => void }) {
  const brief = (b.sections?.brief?.content ?? {}) as Record<string, unknown>;
  const strategy = (b.sections?.strategy?.content ?? {}) as Record<string, unknown>;
  const urgent = b.tasks.filter((t) => t.sla_code === 'qua_han' || t.sla_code === 'canh_bao').slice(0, 6);
  const pendingSubs = b.submissions.filter((s) => s.status === 'pending');
  const pendingEx = b.exceptions.filter((e) => e.status === 'pending');
  const goals = txt(brief.goals_overall) || txt(brief.goals);
  return (
    <>
      <Panel num="01" title="Tổng quan dự án" sub={`Kích hoạt ${fmtDateTime(b.activation?.activated_at)} bởi ${b.activation?.activated_by || '—'} · Marketing Plan ${b.plan?.version_label ?? ''} đã khóa`}>
        <Timeline steps={b.timeline} />
        <div style={{ marginTop: 18 }}>{b.cards ? <ExecutionCards cards={b.cards} /> : null}</div>
        {b.budget.ads_actual ? (
          <p className={b.budget.ads_actual.fallback ? 'mxw-fallback' : 'mxw-lock'} style={{ marginTop: 8 }}>
            Thực chi quảng cáo · {b.budget.ads_actual.source_label}
          </p>
        ) : null}
        {b.client_ads ? (
          <p className="mxw-lock" style={{ marginTop: 4 }}>
            Chi trên tài khoản quảng cáo {fmtVnd(typeof b.client_ads.spend.value === 'number' ? b.client_ads.spend.value : null)}
            {' · '}
            {typeof b.client_ads.leads.value === 'number' ? b.client_ads.leads.value : '—'} lead · {b.client_ads.spend.source_label}
          </p>
        ) : null}
      </Panel>
      <div className="mxw-grid2">
        <Panel title="Cần xử lý ngay">
          {urgent.length || pendingSubs.length || pendingEx.length ? (
            <div style={{ display: 'grid', gap: 8 }}>
              {urgent.map((t) => (
                <div key={t.id} className="mxw-cal__item">
                  <span>
                    <span className="mxw-note">{t.code}</span> <b>{t.title}</b>
                    <span className="mxw-note"> · {taskPerson(t)} · hạn {fmtDate(t.deadline)}</span>
                  </span>
                  <SlaPill code={t.sla_code} label={t.sla_label} pct={t.sla_pct} />
                </div>
              ))}
              {pendingSubs.length ? (
                <div className="mxw-cal__item">
                  <span>
                    <b>{pendingSubs.length}</b> bản nộp chờ Marketing Leader duyệt
                  </span>
                  <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => goTab('approvals')}>
                    Mở phê duyệt
                  </button>
                </div>
              ) : null}
              {pendingEx.length ? (
                <div className="mxw-cal__item">
                  <span>
                    <b>{pendingEx.length}</b> yêu cầu ngoại lệ chờ CEO
                  </span>
                  <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => goTab('approvals')}>
                    Xem
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <Empty title="Không có việc cần xử lý gấp">Mọi việc đang đúng hạn.</Empty>
          )}
        </Panel>
        <Panel title="Định hướng từ Marketing Plan" sub="Thông tin đã khóa khi CEO duyệt.">
          {goals || txt(strategy.direction) || txt(strategy.message) ? (
            <dl className="mxw-kv">
              {goals ? (
                <>
                  <dt>Mục tiêu</dt>
                  <dd>{goals}</dd>
                </>
              ) : null}
              {txt(strategy.direction) ? (
                <>
                  <dt>Định hướng chiến lược</dt>
                  <dd>{txt(strategy.direction)}</dd>
                </>
              ) : null}
              {txt(strategy.message) ? (
                <>
                  <dt>Thông điệp</dt>
                  <dd>{txt(strategy.message)}</dd>
                </>
              ) : null}
              {txt(brief.period) ? (
                <>
                  <dt>Thời gian</dt>
                  <dd>{txt(brief.period)}</dd>
                </>
              ) : null}
            </dl>
          ) : (
            <Empty title="Chưa có dữ liệu" />
          )}
        </Panel>
      </div>
      <Panel title="Phạm vi công việc" sub={`${b.tasks.length} việc · ${b.groups.filter((g) => g.task_count).length} nhóm`}>
        {b.groups.some((g) => g.task_count) ? (
          <div className="mxw-table-wrap" style={{ maxHeight: 360, overflow: 'auto' }}>
            <table className="mxw-scope">
              <thead>
                <tr>
                  <th>Nhóm</th>
                  <th className="num">Việc</th>
                  <th className="num">Đang làm</th>
                  <th className="num">Quá hạn</th>
                  <th className="num">Chờ duyệt</th>
                </tr>
              </thead>
              <tbody>
                {b.groups
                  .filter((g) => g.task_count)
                  .map((g) => {
                    const mine = b.tasks.filter((t) => t.group_code === g.code);
                    return (
                      <tr key={g.code} onClick={() => onWork(g.code)}>
                        <td>
                          <b>{g.code}</b> <span className="mxw-note">{g.name}</span>
                        </td>
                        <td className="num">{mine.length}</td>
                        <td className="num">{mine.filter((t) => t.status === 'DANG_THUC_HIEN').length}</td>
                        <td className="num">{mine.filter((t) => t.sla_code === 'qua_han').length}</td>
                        <td className="num">{mine.filter((t) => t.status === 'CHO_NGHIEM_THU').length}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Chưa có đầu việc" />
        )}
      </Panel>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 02 Work                                                             */
/* ------------------------------------------------------------------ */

const SLA_FILTERS: Array<{ code: string; label: string }> = [
  { code: 'dung_han', label: 'Đúng hạn' },
  { code: 'sap_tre', label: 'Sắp trễ 70%' },
  { code: 'canh_bao', label: 'Cảnh báo 90%' },
  { code: 'qua_han', label: 'Quá hạn' },
  { code: 'cho_duyet', label: 'Chờ duyệt' },
  { code: 'hoan_thanh', label: 'Hoàn thành' },
];

function WorkTab({
  b,
  token,
  run,
  focusGroup,
  onSubmit,
  onException,
}: {
  b: MxBundle;
  token: string;
  run: MxRun;
  focusGroup?: string;
  onSubmit: (t: MxTask) => void;
  onException: (t: MxTask) => void;
}) {
  const [group, setGroup] = useState(focusGroup ?? '');
  const [assignee, setAssignee] = useState('');
  const [sla, setSla] = useState('');
  const [query, setQuery] = useState('');
  const canEdit = b.viewer.can_edit;
  const canReview = b.viewer.can_review;
  useEffect(() => {
    if (focusGroup) setGroup(focusGroup);
  }, [focusGroup]);
  const assignees = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of b.tasks) m.set(t.assignee_staff_id ? String(t.assignee_staff_id) : 'none', taskPerson(t));
    return [...m.entries()];
  }, [b.tasks]);
  const q = query.trim().toLowerCase();
  const list = b.tasks.filter(
    (t) =>
      (!group || t.group_code === group) &&
      (!assignee || (assignee === 'none' ? !t.assignee_staff_id : String(t.assignee_staff_id) === assignee)) &&
      (!sla || t.sla_code === sla) &&
      (!q || `${t.title} ${t.code} ${t.item_code} ${t.assignee_name}`.toLowerCase().includes(q)),
  );
  const st = {
    total: list.length,
    cho_nhan: list.filter((t) => t.status === 'CHO_NHAN').length,
    dang_lam: list.filter((t) => t.status === 'DANG_THUC_HIEN').length,
    cho_duyet: list.filter((t) => t.status === 'CHO_NGHIEM_THU').length,
    hoan_thanh: list.filter((t) => t.status === 'HOAN_THANH').length,
    qua_han: list.filter((t) => t.sla_code === 'qua_han').length,
    canh_bao: list.filter((t) => t.sla_code === 'canh_bao').length,
  };
  return (
    <Panel num="02" title="Quản lý công việc">
      <div className="mxw-stats" style={{ marginBottom: 14 }}>
        <Stat label="Tổng việc" value={st.total} />
        <Stat label="Chờ nhận" value={st.cho_nhan} />
        <Stat label="Đang làm" value={st.dang_lam} />
        <Stat label="Chờ duyệt" value={st.cho_duyet} />
        <Stat label="Hoàn thành" value={st.hoan_thanh} />
        <Stat label="Quá hạn" value={st.qua_han} foot={st.canh_bao ? <Pill tone="alert">{st.canh_bao} cảnh báo 90%</Pill> : undefined} />
      </div>
      <div className="mxw-filters">
        <button type="button" className={`mxw-chip${!group ? ' is-active' : ''}`} onClick={() => setGroup('')}>
          Tất cả <span>{b.tasks.length}</span>
        </button>
        {b.groups.filter((g) => g.task_count > 0).map((g) => (
          <button
            key={g.code}
            type="button"
            className={`mxw-chip${group === g.code ? ' is-active' : ''}`}
            disabled={!g.task_count}
            title={g.name}
            onClick={() => setGroup(group === g.code ? '' : g.code)}
          >
            {g.code} <span>{g.task_count}</span>
          </button>
        ))}
      </div>
      <div className="mxw-filters">
        <select className="mxw-select" style={{ width: 220 }} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">Tất cả nhân sự</option>
          {assignees.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select className="mxw-select" style={{ width: 180 }} value={sla} onChange={(e) => setSla(e.target.value)}>
          <option value="">Tất cả SLA</option>
          {SLA_FILTERS.map((s) => (
            <option key={s.code} value={s.code}>
              {s.label}
            </option>
          ))}
        </select>
        <input className="mxw-input mxw-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Tìm tên, mã, nhân sự" />
        <span className="mxw-note">{list.length} việc</span>
      </div>
      {list.length ? (
        <GroupedBlocks
          key={`${group}|${assignee}|${sla}|${q}`}
          rows={list}
          groupKey={(t) => t.group_code}
          groupLabel={(t) => `${t.group_code} · ${t.group_name}`}
          flags={(t) => ({
            active: t.status === 'DANG_THUC_HIEN',
            overdue: t.sla_code === 'qua_han',
            review: t.status === 'CHO_NGHIEM_THU',
          })}
          render={(slice) => (
        <div className="mxw-table-wrap">
          <table className="mxw-table">
            <thead>
              <tr>
                <th>Task ID</th>
                <th>Nhóm</th>
                <th>Công việc</th>
                <th>Nhân sự</th>
                <th className="num">Giờ KH / TT</th>
                <th>Deadline</th>
                <th>Trạng thái / SLA</th>
                <th>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {slice.map((t) => (
                <tr key={t.id} className={aiRunState(t) === 'running' ? 'mxw-row--ai-running' : undefined}>
                  <td className="code">{t.code}</td>
                  <td>
                    <Pill tone="outline" plain>
                      {t.group_code}
                    </Pill>
                  </td>
                  <td style={{ minWidth: 220 }}>
                    <b>{t.title}</b>
                    {t.from_marketing_plan ? <div className="mxw-lock">Từ Marketing Plan</div> : null}
                    <div className="mxw-note">
                      {t.item_code}
                      {t.qty > 1 ? ` · SL ${t.qty}` : ''}
                    </div>
                    {t.files?.length ? (
                      <div>
                        {t.files.map((f, i) => (
                          <div key={`${f.file_name}-${i}`} className="mxw-lock">
                            {f.file_name} · {f.status_label} · {fmtDateTime(f.submitted_at)} · {f.source_label}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {t.acceptance ? <div className="mxw-note">Nghiệm thu: {t.acceptance}</div> : null}
                    {t.blocker ? <div className="mxw-note" style={{ color: '#b42318' }}>Vướng: {t.blocker}</div> : null}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {t.assignee_staff_id ? (
                      <>
                        {t.assignee_name}
                        {t.assignee_is_ai ? <span className="mxw-ai-tag">AI</span> : null}
                        {approvedAdjust(b, t.id, 'staff') ? (
                          <div className="mxw-lock">CEO đã điều chỉnh</div>
                        ) : t.from_marketing_plan ? (
                          <div className="mxw-lock">Từ Marketing Plan</div>
                        ) : null}
                      </>
                    ) : (
                      <div className="mxw-assignee">
                        <span>{taskPerson(t)}</span>
                        {t.from_marketing_plan ? <PlanLink href={b.plan?.href} /> : null}
                      </div>
                    )}
                  </td>
                  <td className="num">
                    <div>
                      {t.planned_hours ?? '—'}h
                      {t.from_marketing_plan ? <div className="mxw-lock">Từ Marketing Plan</div> : null}
                    </div>
                    {' / '}
                    {t.hours && !t.hours.fallback ? (
                      <span>{typeof t.hours.value === 'number' ? t.hours.value : t.actual_hours ?? 0}h</span>
                    ) : canEdit ? (
                      <input
                        className="mxw-input mxw-input--fallback"
                        style={{ width: 64, minWidth: 0, textAlign: 'right', display: 'inline-block' }}
                        defaultValue={t.actual_hours ?? ''}
                        placeholder="—"
                        onBlur={(e) =>
                          e.target.value !== String(t.actual_hours ?? '') &&
                          void run(() => patchExecutionTask(token, t.id, { actual_hours: e.target.value }), 'Đã cập nhật giờ')
                        }
                      />
                    ) : (
                      `${t.actual_hours ?? '—'}h`
                    )}
                    {t.hours ? <div className={t.hours.fallback ? 'mxw-fallback' : 'mxw-lock'}>{t.hours.source_label}</div> : null}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {fmtDate(t.deadline)}
                    {approvedAdjust(b, t.id, 'deadline') ? (
                      <div className="mxw-lock">CEO đã điều chỉnh</div>
                    ) : t.from_marketing_plan ? (
                      <div className="mxw-lock">Từ Marketing Plan</div>
                    ) : null}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {canEdit && taskStatusOptions(t.status, canReview) ? (
                      <select
                        className="mxw-select"
                        value={t.status}
                        onChange={(e) => void run(() => patchExecutionTask(token, t.id, { status: e.target.value }), 'Đã cập nhật trạng thái')}
                      >
                        {taskStatusOptions(t.status, canReview)!.map((s) => (
                          <option key={s} value={s} disabled={!canReview && (s === 'CAN_SUA' || s === 'HOAN_THANH')}>
                            {TASK_STATUS_LABEL[s] ?? t.status_label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Pill tone={t.status === 'CHO_NHAN' ? 'muted' : 'ok'} plain>
                        {t.status_label}
                      </Pill>
                    )}
                    {aiRunState(t) ? (
                      <>
                        {' '}
                        <AiLiveBadge state={aiRunState(t)!} />
                      </>
                    ) : null}
                    {' '}
                    <SlaPill code={t.sla_code} label={t.sla_label} pct={t.sla_pct} />
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {canEdit && t.status === 'CHO_NHAN' ? (
                      <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={() => void run(() => patchExecutionTask(token, t.id, { accept: true }), 'Đã nhận việc')}>
                        Nhận việc
                      </button>
                    ) : null}
                    {canEdit && (t.status === 'DANG_THUC_HIEN' || t.status === 'CAN_SUA') ? (
                      <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => onSubmit(t)}>
                        Nộp duyệt
                      </button>
                    ) : null}
                    {canEdit && t.status !== 'HOAN_THANH' ? (
                      <button type="button" className="mxw-btn mxw-btn--sm mxw-btn--ghost" title="Đổi deadline / nhân sự (cần CEO duyệt)" onClick={() => onException(t)}>
                        Ngoại lệ
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
          )}
        />
      ) : (
        <Empty title={b.tasks.length ? 'Không có việc khớp bộ lọc' : 'Chưa có đầu việc'} />
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 03 Team                                                             */
/* ------------------------------------------------------------------ */

function TeamTab({ b }: { b: MxBundle }) {
  return (
    <Panel
      num="03"
      title="Nhân sự & Tải việc"
    >
      {b.team.length ? (
        <div className="mxw-table-wrap">
          <table className="mxw-table">
            <thead>
              <tr>
                <th>Nhân sự</th>
                <th>Tải việc</th>
                <th className="num">Việc DA</th>
                <th className="num">Giờ DA</th>
                <th className="num">SP</th>
                <th className="num">Việc mở</th>
                <th className="num">Giờ mở</th>
                <th className="num">Dự án</th>
                <th className="num">Quá hạn</th>
              </tr>
            </thead>
            <tbody>
              {b.team.map((m) => (
                <tr key={m.staff_id}>
                  <td>
                    <div className="mxw-person">
                      <span className="mxw-avatar">{initials(m.name)}</span>
                      <span style={{ minWidth: 0 }}>
                        <span className="mxw-person__name">{m.name}</span>
                        <span className="mxw-person__role">
                          {' '}
                          {m.position_name || m.position_code}
                          {m.is_leader ? ' · Leader dự án' : ''}
                        </span>
                      </span>
                    </div>
                  </td>
                  <td>
                    {m.inactive ? (
                      <Pill tone="muted" plain>Đã nghỉ — cần giao lại</Pill>
                    ) : (
                      <Pill tone={workloadTone(m.status)}>{m.status_label}</Pill>
                    )}
                  </td>
                  <td className="num">
                    {m.project_open}/{m.project_tasks}
                  </td>
                  <td className="num">{m.project_hours}h</td>
                  <td className="num">{m.project_items}</td>
                  <td className="num">{m.open_tasks}</td>
                  <td className="num">{m.open_hours}h</td>
                  <td className="num">{m.project_count}</td>
                  <td className="num">{m.overdue_tasks ? <Pill tone="late">{m.overdue_tasks}</Pill> : 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="Chưa giao trong Marketing Plan">
          <PlanLink href={b.plan?.href} />
        </Empty>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 09 Approvals                                                        */
/* ------------------------------------------------------------------ */

function ApprovalsTab({ b, token, run, onNew }: { b: MxBundle; token: string; run: MxRun; onNew: () => void }) {
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [showAll, setShowAll] = useState(false);
  const pending = b.submissions.filter((s) => s.status === 'pending');
  const history = b.submissions.filter((s) => s.status !== 'pending');
  const canReview = b.viewer.can_review;
  function decide(id: number, decision: 'approve' | 'return') {
    const note = (notes[id] ?? '').trim();
    if (decision === 'return' && !note) {
      window.alert('Nhập lý do trả sửa (bắt buộc).');
      return;
    }
    void run(() => reviewExecutionSubmission(token, id, decision, note), decision === 'approve' ? 'Đã duyệt' : 'Đã trả sửa');
  }
  const SubCard = ({ s }: { s: MxBundle['submissions'][number] }) => (
    <div className={`mxw-sub mxw-sub--${s.status}`}>
      <div className="mxw-sub__top">
        <span>
          <span className="mxw-version">v{s.version}</span> <b>{s.deliverable_code}</b> · {s.item_title || '—'}
        </span>
        <Pill tone={s.status === 'approved' ? 'done' : s.status === 'returned' ? 'late' : 'review'}>{s.status_label}</Pill>
      </div>
      <div className="mxw-sub__meta">
        Nộp bởi {s.submitted_by || '—'} · {fmtDateTime(s.submitted_at)}
        {s.reviewed_at ? ` · Duyệt bởi ${s.reviewed_by} lúc ${fmtDateTime(s.reviewed_at)}` : ''}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {s.has_file ? (
          <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => void downloadExecutionSubmissionFile(token, s.id, s.file_name)}>
            ⬇ {s.file_name}
          </button>
        ) : null}
        {s.file_url ? (
          <a className="mxw-btn mxw-btn--sm" href={s.file_url} target="_blank" rel="noreferrer">
            🔗 Mở link
          </a>
        ) : null}
        {s.note ? <span className="mxw-note">Ghi chú: {s.note}</span> : null}
      </div>
      {s.review_note ? <div className="mxw-msg mxw-msg--info">Nhận xét: {s.review_note}</div> : null}
      {s.status === 'pending' && canReview ? (
        <div style={{ display: 'grid', gap: 8 }}>
          <textarea
            className="mxw-textarea"
            style={{ minHeight: 56 }}
            placeholder="Nhận xét (bắt buộc khi trả sửa)"
            value={notes[s.id] ?? ''}
            onChange={(e) => setNotes((n) => ({ ...n, [s.id]: e.target.value }))}
          />
          <div className="mxw-actions">
            <button type="button" className="mxw-btn mxw-btn--sm mxw-btn--danger" onClick={() => decide(s.id, 'return')}>
              Trả sửa
            </button>
            <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={() => decide(s.id, 'approve')}>
              Duyệt
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
  return (
    <>
      <Panel
        num="09"
        title="Trung tâm phê duyệt"
        sub="Mỗi lần nộp tạo một phiên bản mới (không ghi đè). Trả sửa bắt buộc có nhận xét. Marketing Leader duyệt sản phẩm."
        actions={
          b.viewer.can_edit ? (
            <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={onNew}>
              + Nộp sản phẩm
            </button>
          ) : null
        }
      >
        <h3 className="mxw-subhead" style={{ marginTop: 0 }}>Chờ duyệt ({pending.length})</h3>
        {pending.length ? <div style={{ display: 'grid', gap: 10 }}>{pending.map((s) => <SubCard key={s.id} s={s} />)}</div> : <Empty title="Không có bản nộp chờ duyệt" />}
        <h3 className="mxw-subhead">Lịch sử phiên bản ({history.length})</h3>
        {history.length ? (
          <div style={{ display: 'grid', gap: 10 }}>
            {(showAll ? history : history.slice(0, 6)).map((s) => (
              <SubCard key={s.id} s={s} />
            ))}
            {history.length > 6 ? (
              <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Thu gọn' : `Xem thêm ${history.length - 6}`}
              </button>
            ) : null}
          </div>
        ) : (
          <Empty title="Chưa có lịch sử" />
        )}
      </Panel>
      <Panel title="Yêu cầu ngoại lệ → CEO" sub="Đổi deadline hoặc đổi nhân sự so với Marketing Plan đã duyệt phải được CEO chấp thuận.">
        {b.exceptions.length ? (
          <div className="mxw-table-wrap">
            <table className="mxw-table">
              <thead>
                <tr>
                  <th>Việc</th>
                  <th>Loại</th>
                  <th>Hiện tại → Đề xuất</th>
                  <th>Lý do</th>
                  <th>Trạng thái</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {b.exceptions.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <span className="code">{e.task_code}</span>
                      <div>{e.task_title}</div>
                    </td>
                    <td>{e.kind_label}</td>
                    <td>
                      {e.current_value || '—'} → <b>{e.requested_value || '—'}</b>
                    </td>
                    <td>
                      {e.reason}
                      <div className="mxw-note">
                        {e.requested_by} · {fmtDateTime(e.requested_at)}
                      </div>
                      {e.decision_note ? <div className="mxw-note">CEO: {e.decision_note}</div> : null}
                    </td>
                    <td>
                      <Pill tone={e.status === 'approved' ? 'done' : e.status === 'rejected' ? 'late' : 'review'}>{e.status_label}</Pill>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {e.status === 'pending' && b.viewer.can_decide_exception ? (
                        <>
                          <button
                            type="button"
                            className="mxw-btn mxw-btn--sm mxw-btn--danger"
                            onClick={() => {
                              const note = window.prompt('Lý do từ chối (bắt buộc):') ?? '';
                              if (note.trim()) void run(() => decideExecutionException(token, e.id, 'reject', note.trim()), 'Đã từ chối');
                            }}
                          >
                            Từ chối
                          </button>{' '}
                          <button
                            type="button"
                            className="mxw-btn mxw-btn--primary mxw-btn--sm"
                            onClick={() => void run(() => decideExecutionException(token, e.id, 'approve', ''), 'CEO đã duyệt ngoại lệ')}
                          >
                            Duyệt
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Chưa có yêu cầu ngoại lệ" />
        )}
      </Panel>
    </>
  );
}

function SubmitModal({
  b,
  token,
  preset,
  onClose,
  run,
}: {
  b: MxBundle;
  token: string;
  preset: { item?: MxItem; task?: MxTask };
  onClose: () => void;
  run: MxRun;
}) {
  const options = useMemo(() => {
    const out: Array<{ key: string; label: string; item_id?: number; task_id?: number }> = [];
    for (const k of ['content', 'media', 'ads', 'crm'] as const) {
      for (const i of b.items[k]) out.push({ key: `i${i.id}`, label: `${i.code} · ${i.title}`, item_id: i.id });
    }
    for (const t of b.tasks) if (t.status !== 'HOAN_THANH') out.push({ key: `t${t.id}`, label: `${t.code} · ${t.title}`, task_id: t.id });
    return out;
  }, [b]);
  const [sel, setSel] = useState(preset.item ? `i${preset.item.id}` : preset.task ? `t${preset.task.id}` : options[0]?.key ?? '');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const opt = options.find((o) => o.key === sel);
  async function submit() {
    if (!opt) return;
    setBusy(true);
    const ok = await run(
      () => createExecutionSubmission(token, b.lead.id, { item_id: opt.item_id, task_id: opt.task_id, file_url: url.trim(), file, note: note.trim() }),
      'Đã nộp — chờ Marketing Leader duyệt',
    );
    setBusy(false);
    if (ok) onClose();
  }
  return (
    <div className="mxw-modal-back" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="mxw-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Nộp sản phẩm để duyệt</h3>
        <label className="mxw-field">
          Sản phẩm / Deliverable ID
          <select className="mxw-select" value={sel} onChange={(e) => setSel(e.target.value)}>
            {options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="mxw-field">
          Link sản phẩm (Drive, Canva, Figma…)
          <input className="mxw-input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
        </label>
        <label className="mxw-field">
          hoặc tải file (tối đa 50 MB)
          <input className="mxw-input" type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>
        <label className="mxw-field">
          Ghi chú
          <textarea className="mxw-textarea" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <p className="mxw-note">Mỗi lần nộp tạo phiên bản mới; phiên bản cũ được giữ nguyên để đối chiếu.</p>
        <div className="mxw-actions">
          <button type="button" className="mxw-btn" onClick={onClose}>
            Hủy
          </button>
          <button type="button" className="mxw-btn mxw-btn--primary" disabled={busy || !opt || (!url.trim() && !file)} onClick={() => void submit()}>
            {busy ? 'Đang nộp…' : 'Nộp duyệt'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ExceptionModal({ b, token, task, run, onClose }: { b: MxBundle; token: string; task: MxTask; run: MxRun; onClose: () => void }) {
  const [kind, setKind] = useState<'deadline' | 'staff'>('deadline');
  const [deadline, setDeadline] = useState(task.deadline ?? '');
  const [staff, setStaff] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  async function submit() {
    const ok = await run(
      () =>
        createExecutionException(token, b.lead.id, {
          task_id: task.id,
          kind,
          requested_deadline: kind === 'deadline' ? deadline : undefined,
          requested_staff_id: kind === 'staff' ? staff : undefined,
          reason,
        }),
      'Đã gửi yêu cầu ngoại lệ tới CEO',
    );
    if (ok) onClose();
  }
  return (
    <div className="mxw-modal-back" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="mxw-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Yêu cầu ngoại lệ · {task.code}</h3>
        <p className="mxw-note" style={{ margin: 0 }}>
          {task.title} · hiện tại: {taskPerson(task)} · hạn {fmtDate(task.deadline)}
        </p>
        <div className="mxw-filters" style={{ marginBottom: 0 }}>
          <button type="button" className={`mxw-chip${kind === 'deadline' ? ' is-active' : ''}`} onClick={() => setKind('deadline')}>
            Đổi deadline
          </button>
          <button type="button" className={`mxw-chip${kind === 'staff' ? ' is-active' : ''}`} onClick={() => setKind('staff')}>
            Đổi nhân sự
          </button>
        </div>
        {kind === 'deadline' ? (
          <label className="mxw-field">
            Deadline mới
            <input className="mxw-input" type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
          </label>
        ) : (
          <label className="mxw-field">
            Nhân sự mới
            <select className="mxw-select" value={staff ?? ''} onChange={(e) => setStaff(e.target.value ? Number(e.target.value) : null)}>
              <option value="">— Chọn —</option>
              {b.staff_options.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.open_tasks} việc · {s.status_label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="mxw-field">
          Lý do *
          <textarea className="mxw-textarea" value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="mxw-actions">
          <button type="button" className="mxw-btn" onClick={onClose}>
            Hủy
          </button>
          <button
            type="button"
            className="mxw-btn mxw-btn--primary"
            disabled={!reason.trim() || (kind === 'deadline' ? !deadline : !staff)}
            onClick={() => void submit()}
          >
            Gửi CEO duyệt
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 10 Budget                                                           */
/* ------------------------------------------------------------------ */

function BudgetTab({ b, token, run }: { b: MxBundle; token: string; run: MxRun }) {
  const bg = b.budget;
  const canEdit = b.viewer.can_edit;
  const [form, setForm] = useState({ category: 'production', channel: '', amount_vnd: '', spent_on: '', note: '', otherChannel: false });
  async function add() {
    const amount = parseViAmount(form.amount_vnd);
    if (amount == null || amount <= 0) return;
    const next = bg.total_spent_vnd + amount;
    const overPlan = bg.total_planned_vnd > 0 && next > bg.total_planned_vnd;
    const overCap = bg.contract_cap_vnd != null && next > bg.contract_cap_vnd;
    let confirm = false;
    if (overPlan || overCap) {
      const why = overCap ? 'giá trị hợp đồng' : 'kế hoạch';
      if (!window.confirm(`Khoản ${fmtVnd(amount)} làm thực chi ${fmtVnd(next)} vượt ${why}. Ghi nhận?`)) return;
      confirm = true;
    }
    const ok = await run(
      () => addExecutionBudgetEntry(token, b.lead.id, { ...form, amount_vnd: amount, confirm_overspend: confirm }),
      'Đã ghi nhận khoản chi',
    );
    if (ok) setForm({ category: form.category, channel: '', amount_vnd: '', spent_on: '', note: '', otherChannel: false });
  }
  const base = bg.contract_cap_vnd ?? bg.total_planned_vnd;
  return (
    <>
      <Panel num="10" title="Ngân sách">
        <div className="mxw-stats">
          <Stat label="Giá trị hợp đồng" value={bg.contract_cap_vnd ? fmtShortVnd(bg.contract_cap_vnd) : 'Chưa có dữ liệu'} />
          <Stat label="Kế hoạch (ads + sản xuất)" value={fmtShortVnd(bg.total_planned_vnd)} foot={`Ads ${fmtShortVnd(bg.ads_planned_vnd)} · SX ${fmtShortVnd(bg.production_planned_vnd)}`} />
          <Stat
            accent
            label="Thực chi"
            value={fmtShortVnd(bg.total_spent_vnd)}
            bar={base ? bg.burn_pct ?? 0 : null}
            barTone={bg.burn_pct != null && bg.burn_pct > 100 ? 'late' : bg.burn_pct != null && bg.burn_pct >= 90 ? 'warn' : undefined}
            foot={base ? `${bg.burn_pct ?? 0}% ${bg.contract_cap_vnd ? 'giá trị HĐ' : 'kế hoạch'}` : 'Chưa có dữ liệu'}
          />
          <Stat
            label="Còn lại"
            value={bg.remaining_vnd != null ? fmtShortVnd(bg.remaining_vnd) : '—'}
            foot={
              <>
                {bg.over_cap ? <Pill tone="late">Kế hoạch vượt giá trị HĐ</Pill> : null}
                {bg.over_plan ? <Pill tone="late">Thực chi vượt kế hoạch</Pill> : null}
                {bg.over_spend_cap ? <Pill tone="late">Thực chi vượt giá trị HĐ</Pill> : null}
              </>
            }
          />
        </div>
        <h3 className="mxw-subhead">Theo kênh quảng cáo</h3>
        <p className="mxw-note" style={{ marginTop: -6 }}>Thực chi kênh = tổng Đã chi trên chiến dịch.</p>
        {bg.ads_actual ? <p className={bg.ads_actual.fallback ? 'mxw-fallback' : 'mxw-lock'}>{bg.ads_actual.source_label}</p> : null}
        {bg.by_channel.length ? (
          <div className="mxw-table-wrap">
            <table className="mxw-table">
              <thead>
                <tr>
                  <th>Kênh</th>
                  <th className="num">Kế hoạch MP</th>
                  <th className="num">Phân bổ chiến dịch</th>
                  <th className="num">Thực chi</th>
                  <th className="num">Còn lại</th>
                  <th>% dùng</th>
                </tr>
              </thead>
              <tbody>
                {bg.by_channel.map((c) => (
                  <tr key={c.channel}>
                    <td>
                      <b>{c.channel}</b>
                    </td>
                    <td className="num">{fmtVnd(c.planned_vnd)}</td>
                    <td className="num">{fmtVnd(c.allocated_vnd)}</td>
                    <td className="num">{fmtVnd(c.spent_vnd)}</td>
                    <td className="num">{fmtVnd(c.remaining_vnd)}</td>
                    <td style={{ minWidth: 120 }}>
                      {c.burn_pct != null ? (
                        <div style={{ display: 'grid', gap: 4 }}>
                          <div className={`mxw-bar${c.burn_pct > 100 ? ' mxw-bar--late' : c.burn_pct >= 90 ? ' mxw-bar--warn' : ''}`}>
                            <span style={{ width: `${Math.min(100, c.burn_pct)}%` }} />
                          </div>
                          <span className="mxw-note">{c.burn_pct}%</span>
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Chưa có ngân sách theo kênh" />
        )}
        {bg.production_lines.filter((p) => p.kind !== 'media' || b.modules?.media).length ? (
          <>
            <h3 className="mxw-subhead">Chi phí sản xuất theo hạng mục</h3>
            <div className="mxw-table-wrap">
              <table className="mxw-table">
                <tbody>
                  {bg.production_lines.filter((p) => p.kind !== 'media' || b.modules?.media).map((p) => (
                    <tr key={p.code}>
                      <td className="code">{p.code}</td>
                      <td>{p.title}</td>
                      <td className="num">{fmtVnd(p.planned_vnd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </Panel>
      <Panel title="Chi phí sản xuất và thuê ngoài">
        {bg.entries.length ? (
          <div className="mxw-table-wrap">
            <table className="mxw-table">
              <thead>
                <tr>
                  <th>Ngày</th>
                  <th>Loại</th>
                  <th>Kênh / hạng mục</th>
                  <th className="num">Số tiền</th>
                  <th>Ghi chú</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {bg.entries.map((e) => (
                  <tr key={e.id}>
                    <td>{fmtDate(e.spent_on)}</td>
                    <td>{e.category_label}</td>
                    <td>{e.channel || '—'}</td>
                    <td className="num">{fmtVnd(e.amount_vnd)}</td>
                    <td>
                      {e.note}
                      <div className="mxw-note">{e.created_by}</div>
                    </td>
                    <td>
                      {canEdit ? (
                        <button
                          type="button"
                          className="mxw-btn mxw-btn--sm mxw-btn--ghost mxw-btn--danger"
                          onClick={() => window.confirm('Xóa khoản chi này?') && void run(() => deleteExecutionBudgetEntry(token, e.id), 'Đã xóa')}
                        >
                          ✕
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Chưa có khoản chi nào" />
        )}
        {canEdit ? (
          <div className="mxw-inline-form">
            <div className="mxw-form-grid">
              <label className="mxw-field">
                Loại
                <select className="mxw-select" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                  <option value="production">Sản xuất</option>
                  <option value="outsource">Thuê ngoài</option>
                  <option value="other">Khác</option>
                </select>
              </label>
              <label className="mxw-field">
                Kênh / hạng mục
                <select
                  className="mxw-select"
                  value={form.otherChannel ? '__other__' : form.channel}
                  onChange={(e) => {
                    if (e.target.value === '__other__') setForm({ ...form, otherChannel: true, channel: '' });
                    else setForm({ ...form, otherChannel: false, channel: e.target.value });
                  }}
                >
                  <option value="">Chọn kênh</option>
                  {(b.plan_channels?.length ? b.plan_channels : bg.by_channel.map((c) => c.channel)).map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                  <option value="__other__">Khác</option>
                </select>
                {form.otherChannel ? (
                  <input className="mxw-input" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })} placeholder="Kênh" />
                ) : null}
              </label>
              <label className="mxw-field">
                Số tiền (đ) *
                <input
                  className="mxw-input"
                  inputMode="numeric"
                  value={form.amount_vnd}
                  placeholder="0"
                  onChange={(e) => setForm({ ...form, amount_vnd: e.target.value })}
                  onBlur={() => {
                    const n = parseViAmount(form.amount_vnd);
                    if (n != null) setForm({ ...form, amount_vnd: formatViInput(n) });
                  }}
                />
              </label>
              <label className="mxw-field">
                Ngày chi
                <input className="mxw-input" type="date" value={form.spent_on} onChange={(e) => setForm({ ...form, spent_on: e.target.value })} />
              </label>
              <label className="mxw-field">
                Ghi chú
                <input className="mxw-input" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
              </label>
              <button type="button" className="mxw-btn mxw-btn--primary" disabled={!form.amount_vnd.trim()} onClick={() => void add()}>
                + Ghi nhận
              </button>
            </div>
          </div>
        ) : null}
      </Panel>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 11 KPI                                                              */
/* ------------------------------------------------------------------ */

function KpiTab({ b, token, run }: { b: MxBundle; token: string; run: MxRun }) {
  const canEdit = b.viewer.can_edit;
  const [form, setForm] = useState({ name: '', unit: '', target: '', period: '' });
  const locked = b.kpis.filter((k) => k.locked);
  const extra = b.kpis.filter((k) => !k.locked);
  const Table = ({ rows }: { rows: MxBundle['kpis'] }) => (
    <div className="mxw-table-wrap">
      <table className="mxw-table">
        <thead>
          <tr>
            <th>Nhóm</th>
            <th>KPI</th>
            <th className="num">Mục tiêu</th>
            <th className="num">Thực tế</th>
            <th>Kỳ</th>
            <th>% đạt</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((k) => (
            <tr key={k.id}>
              <td className="muted">{k.group_name || '—'}</td>
              <td>
                <b>{k.name}</b>
                {k.locked ? <div className="mxw-lock">🔒 {k.source === 'estimate' ? 'Từ Estimated KPI' : 'Cam kết từ Marketing Plan 09'}</div> : null}
              </td>
              <td className="num">
                {k.target_num != null ? k.target_num.toLocaleString('vi-VN') : k.target || '—'} {k.unit}
              </td>
              <td className="num">
                {k.actual && !k.actual.fallback ? (
                  typeof k.actual.value === 'number' ? k.actual.value.toLocaleString('vi-VN') : '—'
                ) : canEdit ? (
                  <input
                    className="mxw-input mxw-input--fallback"
                    style={{ width: 100, minWidth: 0, textAlign: 'right' }}
                    defaultValue={k.actual_num ?? ''}
                    placeholder="—"
                    onBlur={(e) => e.target.value !== String(k.actual_num ?? '') && void run(() => patchExecutionKpi(token, k.id, { actual_num: e.target.value }), 'Đã cập nhật KPI')}
                  />
                ) : (
                  k.actual_num ?? '—'
                )}
                {k.actual ? <div className={k.actual.fallback ? 'mxw-fallback' : 'mxw-lock'}>{k.actual.source_label}</div> : null}
              </td>
              <td>
                {canEdit && !(k.locked && k.period) ? (
                  <input
                    className="mxw-input"
                    style={{ width: 110, minWidth: 0 }}
                    defaultValue={k.period}
                    onBlur={(e) => e.target.value !== k.period && void run(() => patchExecutionKpi(token, k.id, { period: e.target.value }))}
                  />
                ) : (
                  k.period || '—'
                )}
              </td>
              <td style={{ minWidth: 120 }}>
                {k.achieved_pct != null ? (
                  <Pill tone={k.achieved_pct >= 100 ? 'done' : k.achieved_pct >= 70 ? 'ok' : k.achieved_pct >= 40 ? 'warn' : 'late'}>{k.achieved_pct}%</Pill>
                ) : (
                  <span className="mxw-note">Chưa có dữ liệu</span>
                )}
              </td>
              <td>
                {canEdit && !k.locked ? (
                  <button
                    type="button"
                    className="mxw-btn mxw-btn--sm mxw-btn--ghost mxw-btn--danger"
                    onClick={() => window.confirm('Xóa KPI bổ sung?') && void run(() => deleteExecutionKpi(token, k.id), 'Đã xóa')}
                  >
                    ✕
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <Panel num="11" title="KPI">
      <h3 className="mxw-subhead" style={{ marginTop: 0 }}>KPI cam kết ({locked.length})</h3>
      {locked.length ? <Table rows={locked} /> : <Empty title="Marketing Plan mục 09 chưa có KPI" />}
      <h3 className="mxw-subhead">KPI bổ sung ({extra.length})</h3>
      {extra.length ? <Table rows={extra} /> : <Empty title="Chưa có KPI bổ sung" />}
      {canEdit ? (
        <div className="mxw-inline-form">
          <div className="mxw-form-grid">
            <label className="mxw-field" style={{ gridColumn: 'span 2' }}>
              Tên KPI *
              <input className="mxw-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="mxw-field">
              Đơn vị
              <input className="mxw-input" value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} />
            </label>
            <label className="mxw-field">
              Mục tiêu
              <input className="mxw-input" value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} />
            </label>
            <label className="mxw-field">
              Kỳ
              <input className="mxw-input" value={form.period} onChange={(e) => setForm({ ...form, period: e.target.value })} />
            </label>
            <button
              type="button"
              className="mxw-btn mxw-btn--primary"
              disabled={!form.name.trim()}
              onClick={() =>
                void run(() => addExecutionKpi(token, b.lead.id, form), 'Đã thêm KPI').then((ok) => ok && setForm({ name: '', unit: '', target: '', period: '' }))
              }
            >
              + Thêm KPI
            </button>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 12 Report                                                           */
/* ------------------------------------------------------------------ */

function ReportTab({ b, token, onError }: { b: MxBundle; token: string; onError: (m: string) => void }) {
  const fmt = (v: number, unit: string) => (unit === 'đ' ? fmtVnd(v) : `${v.toLocaleString('vi-VN')} ${unit}`);
  return (
    <Panel
      num="12"
      title="Báo cáo"
      sub={fmtDateTime(b.report.generated_at)}
      actions={
        <>
          <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => window.print()}>
            In / Lưu PDF
          </button>
          <button
            type="button"
            className="mxw-btn mxw-btn--primary mxw-btn--sm"
            onClick={() => void downloadExecutionReportCsv(token, b.lead.id).catch((e: unknown) => onError(e instanceof Error ? e.message : 'Tải CSV thất bại'))}
          >
            Xuất CSV
          </button>
        </>
      }
    >
      <dl className="mxw-kv" style={{ marginBottom: 14 }}>
        <dt>Khách hàng / dự án</dt>
        <dd>
          {b.lead.name} · {b.activation?.project_code}
        </dd>
        <dt>Hợp đồng</dt>
        <dd>{b.contract?.code ?? 'Chưa có'}</dd>
        <dt>Marketing Plan</dt>
        <dd>
          {b.plan?.code} · {b.plan?.version_label} · {b.plan?.workflow_label}
        </dd>
      </dl>
      <div className="mxw-table-wrap">
        <table className="mxw-table">
          <thead>
            <tr>
              <th>Hạng mục</th>
              <th className="num">Kế hoạch</th>
              <th className="num">Kết quả</th>
              <th>Tiến độ</th>
              <th>Nguồn dữ liệu</th>
              <th>Trạng thái</th>
            </tr>
          </thead>
          <tbody>
            {b.report.rows.filter((r) => r.key !== 'media' || (b.modules?.media ?? b.items.media.length > 0)).map((r) => (
              <tr key={r.key}>
                <td>
                  <b>{r.label}</b>
                </td>
                <td className="num">{fmt(r.plan, r.unit)}</td>
                <td className="num">{fmt(r.actual, r.unit)}</td>
                <td style={{ minWidth: 130 }}>
                  {r.pct != null ? (
                    <div style={{ display: 'grid', gap: 4 }}>
                      <div className="mxw-bar">
                        <span style={{ width: `${Math.min(100, r.pct)}%` }} />
                      </div>
                      <span className="mxw-note">{r.pct}%</span>
                    </div>
                  ) : (
                    <span className="mxw-note">—</span>
                  )}
                </td>
                <td className="muted">{r.source}</td>
                <td>
                  <Pill tone={r.status === 'Đạt' ? 'done' : r.status === 'Chưa có dữ liệu' ? 'muted' : 'ok'}>{r.status}</Pill>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
