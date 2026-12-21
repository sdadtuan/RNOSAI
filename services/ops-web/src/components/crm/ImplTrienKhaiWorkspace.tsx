'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  acceptLeadImplProject,
  activateLeadImplTasks,
  approveLeadImplPlan,
  assignLeadImplProjectLeader,
  applyLeadImplPlanProposal,
  changeRequestLeadImplPlan,
  claimLeadImplementation,
  createLeadImplPlanDraft,
  downloadLeadImplPlanXlsx,
  fetchLeadContractReadiness,
  fetchLeadImplPlan,
  fetchLeadImplPlanProposal,
  fetchLeadImplProject,
  fetchLeadImplTasks,
  previewLeadImplPlanProposal,
  returnLeadImplPlan,
  reviseLeadImplPlan,
  submitLeadImplPlan,
  updateLeadImplPlanRows,
  type LeadImplPlanProposal,
  type LeadFunnelSnapshot,
  type LeadImplPlanSnapshot,
  type LeadImplProjectSnapshot,
  type LeadImplTasksSnapshot,
} from '@/lib/api';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import type { StoredStaffUser } from '@/lib/auth';
import {
  IMPL_STEPS,
  implBannerSla,
  implCurrentStep,
  implDateLabel,
  implDefaultTab,
  implHours,
  implInitials,
  implInviteLabel,
  implLeaderAccepted,
  implNowActor,
  implNowWhat,
  implProjectStatusLabel,
  implProjectTone,
  implVersionStatusLabel,
  implVersionTag,
  implVnd,
  type ImplTabId,
} from '@/lib/crm/impl-ui';
import { ImplWorkspacePlan, type ImplPlanEditableRow } from '@/components/crm/ImplWorkspacePlan';
import { ImplWorkspaceTasks } from '@/components/crm/ImplWorkspaceTasks';
import './impl-workspace.css';

type Handoff = NonNullable<NonNullable<LeadFunnelSnapshot['presales']>['implementation_handoff']>;

function rowKey(row: { id?: number }, index: number): string {
  return String(row.id ?? `new-${index}`);
}

function planRowsPayload(rows: ImplPlanEditableRow[]) {
  return rows.map((row, index) => {
    const { _key, assignee_name, predecessor_keys, predecessor_row_ids, ...rest } = row;
    const indexes = (predecessor_keys ?? [])
      .map((key) => rows.findIndex((item) => item._key === key))
      .filter((item) => item >= 0 && item !== index);
    return {
      ...rest,
      predecessor_indexes: indexes,
      source: row.source ?? (row.item_code ? 'library' : 'custom'),
    };
  });
}

export function ImplTrienKhaiWorkspace({
  token,
  leadId,
  handoff,
  user,
  lifecycleId = null,
  onFunnelChange,
  onProjectActive,
  onMessage,
  onError,
}: {
  token: string;
  leadId: number;
  handoff?: Handoff | null;
  user: StoredStaffUser | null;
  lifecycleId?: number | null;
  onFunnelChange?: (funnel: LeadFunnelSnapshot) => void;
  onProjectActive?: (active: boolean) => void;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<LeadImplProjectSnapshot | null>(null);
  const [planSnap, setPlanSnap] = useState<LeadImplPlanSnapshot | null>(null);
  const [taskSnap, setTaskSnap] = useState<LeadImplTasksSnapshot | null>(null);
  const [rows, setRows] = useState<ImplPlanEditableRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitErrors, setSubmitErrors] = useState<string[]>([]);
  const [planProposal, setPlanProposal] = useState<LeadImplPlanProposal | null>(null);
  const [assignStaffId, setAssignStaffId] = useState<number | ''>('');
  const [returnComment, setReturnComment] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [tab, setTab] = useState<ImplTabId>('history');
  const [resolvedLifecycle, setResolvedLifecycle] = useState<number | null>(lifecycleId);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const pickedTab = useRef(false);
  const viewerCeo = Boolean(user && (isCeoPosition(user) || isSuperAdmin(user)));

  const applyPlan = useCallback((plan: LeadImplPlanSnapshot) => {
    setPlanSnap(plan);
    const keyed = (plan.plan?.rows ?? []).map((row, index) => ({ ...row, _key: rowKey(row, index) }));
    const keyById = new Map(keyed.filter((row) => row.id != null).map((row) => [row.id as number, row._key]));
    setRows(
      keyed.map((row) => ({
        ...row,
        predecessor_keys: (row.predecessor_row_ids ?? [])
          .map((id) => keyById.get(id))
          .filter((key): key is string => Boolean(key)),
      })),
    );
  }, []);

  const refresh = useCallback(async () => {
    const projectSnap = await fetchLeadImplProject(token, leadId);
    if (!projectSnap.project) {
      setSnapshot(projectSnap);
      setPlanSnap(null);
      setRows([]);
      setTaskSnap(null);
      return;
    }
    const [plan, tasks] = await Promise.all([fetchLeadImplPlan(token, leadId), fetchLeadImplTasks(token, leadId)]);
    setSnapshot(projectSnap);
    applyPlan(plan);
    setTaskSnap(tasks);
  }, [token, leadId, applyPlan]);

  useEffect(() => {
    let cancel = false;
    setLoaded(false);
    setSnapshot(null);
    setPlanSnap(null);
    setRows([]);
    setTaskSnap(null);
    pickedTab.current = false;
    void refresh()
      .then(() => {
        if (!cancel) setLoadErr(null);
      })
      .catch((err: unknown) => {
        if (!cancel) setLoadErr(err instanceof Error ? err.message : 'Không tải được dự án');
      })
      .finally(() => {
        if (!cancel) setLoaded(true);
      });
    return () => {
      cancel = true;
    };
  }, [refresh]);

  useEffect(() => {
    if (!loaded) return;
    onProjectActive?.(Boolean(snapshot?.project));
  }, [loaded, snapshot, onProjectActive]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setResolvedLifecycle(lifecycleId && lifecycleId > 0 ? lifecycleId : null);
  }, [lifecycleId]);

  useEffect(() => {
    if (!snapshot?.project || (lifecycleId && lifecycleId > 0)) return;
    let cancel = false;
    void fetchLeadContractReadiness(token, leadId)
      .then((data) => {
        if (cancel) return;
        const id = Number(data.lifecycle_id ?? 0);
        if (id > 0) setResolvedLifecycle(id);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [snapshot, lifecycleId, token, leadId]);

  const project = snapshot?.project ?? null;
  const tasks = taskSnap?.tasks ?? [];
  const activeTasks = tasks.filter((task) => task.status !== 'HUY');
  const version = planSnap?.plan?.current_version;
  const versionId = version?.id;
  const caps = planSnap?.capabilities;
  const tasksActivated = Boolean(taskSnap?.project?.tasks_activated_at);
  const stepInfo = project ? implCurrentStep(project.status, { tasksActivated, tasks }) : { step: 1 as const, allDone: false };

  useEffect(() => {
    const vid = planSnap?.plan?.current_version?.id;
    if (!vid || !planSnap?.plan) {
      setPlanProposal(null);
      return;
    }
    const showProposal = Boolean(caps?.can_edit || caps?.can_review) && tab === 'plan';
    if (!showProposal) {
      setPlanProposal(null);
      return;
    }
    let cancel = false;
    const timer = setTimeout(() => {
      const run = caps?.can_edit
        ? previewLeadImplPlanProposal(token, leadId, vid, planRowsPayload(rows))
        : fetchLeadImplPlanProposal(token, leadId, vid);
      void run
        .then((out) => {
          if (!cancel) setPlanProposal(out);
        })
        .catch(() => {
          if (!cancel) setPlanProposal(null);
        });
    }, 350);
    return () => {
      cancel = true;
      clearTimeout(timer);
    };
  }, [token, leadId, rows, caps?.can_edit, caps?.can_review, planSnap, tab]);

  useEffect(() => {
    if (pickedTab.current || !project) return;
    setTab(implDefaultTab({ taskCount: activeTasks.length, leaderAccepted: implLeaderAccepted(project.status) }));
  }, [project, activeTasks.length]);

  const doneCount = activeTasks.filter((task) => task.status === 'HOAN_THANH').length;
  const plannedHours = activeTasks.reduce((sum, task) => sum + (Number(task.planned_hours) || 0), 0);
  const actualHours = activeTasks.reduce((sum, task) => sum + (Number(task.actual_hours) || 0), 0);
  const showCost = Boolean(viewerCeo && caps?.can_view_cost && planSnap?.plan?.cost_summary);
  const viewerIsAssignee = tasks.some((task) => task.capabilities?.can_accept || task.capabilities?.can_log || task.capabilities?.can_submit);
  const actor = project
    ? implNowActor({
        status: project.status,
        canAccept: Boolean(snapshot?.can_accept),
        canCeoAssign: Boolean(snapshot?.can_ceo_assign && viewerCeo),
        tasksActivated,
        leaderName: project.marketing_leader_name,
        inviteName: snapshot?.current_invite?.staff_name,
        viewerIsAssignee,
      })
    : null;
  const what = project
    ? implNowWhat({
        status: project.status,
        canAccept: Boolean(snapshot?.can_accept),
        canCeoAssign: Boolean(snapshot?.can_ceo_assign && viewerCeo),
        tasksActivated,
        versionLabel: version?.version_label,
      })
    : '';
  const sla = project
    ? implBannerSla(
        {
          status: project.status,
          tasksActivated,
          inviteExpiresAt: snapshot?.current_invite?.expires_at,
          planSlaDueAt: project.plan_sla_due_at,
          activationDueAt: taskSnap?.activation_sla?.due_at ?? taskSnap?.project?.activation_due_at,
          tasks,
        },
        nowMs,
      )
    : '';

  async function mutate(fn: () => Promise<void>, okMsg: string) {
    setBusy(true);
    try {
      await fn();
      await refresh();
      onMessage?.(okMsg);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lỗi thao tác');
    } finally {
      setBusy(false);
    }
  }

  async function onSave() {
    if (!versionId) return;
    setBusy(true);
    try {
      await updateLeadImplPlanRows(token, leadId, versionId, planRowsPayload(rows));
      await refresh();
      onMessage?.('Đã lưu kế hoạch');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lưu thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onApplyProposal() {
    if (!versionId) return;
    setBusy(true);
    try {
      const out = await applyLeadImplPlanProposal(token, leadId, versionId);
      setRows(
        rows.map((row) => {
          const patch = out.rows.find((item) => item.id === row.id);
          if (!patch?.assignee_staff_id) return row;
          return { ...row, assignee_staff_id: patch.assignee_staff_id, assignee_name: patch.assignee_name };
        }),
      );
      await refresh();
      onMessage?.(`Đã áp dụng đề xuất (${out.filled} dòng)`);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Không áp dụng được đề xuất');
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit() {
    if (!versionId) return;
    setBusy(true);
    setSubmitErrors([]);
    try {
      await updateLeadImplPlanRows(token, leadId, versionId, planRowsPayload(rows));
      const out = await submitLeadImplPlan(token, leadId, versionId);
      if (!out.ok) {
        setSubmitErrors(out.errors ?? ['Không trình được']);
        return;
      }
      await refresh();
      onMessage?.('Đã trình CEO duyệt');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Trình CEO thất bại');
    } finally {
      setBusy(false);
    }
  }

  const planTabLabel = useMemo(() => {
    const tag = implVersionTag(version?.version_label);
    return tag ? `Kế hoạch (${tag})` : 'Kế hoạch';
  }, [version?.version_label]);

  function chooseTab(next: ImplTabId) {
    pickedTab.current = true;
    setTab(next);
  }

  if (!loaded && !project) {
    return (
      <section className="impl-ws" aria-label="Triển khai">
        <p className="impl-empty">Đang tải…</p>
      </section>
    );
  }

  if (!project) {
    const pending = handoff?.status === 'pending';
    const claimed = handoff?.status === 'claimed';
    if (!pending && !claimed && !loadErr) return null;
    const legacySla = handoff?.timer_overdue ? 'Quá hạn' : handoff?.accept_due_at ? implBannerSla({ status: 'CHO_TRIEN_KHAI', tasksActivated: false, inviteExpiresAt: handoff.accept_due_at, tasks: [] }, nowMs) : '';
    return (
      <section className="impl-ws" aria-label="Triển khai">
        <header className="impl-head">
          <h3>Triển khai</h3>
          <span className={`impl-pill impl-pill--${claimed ? 'green' : 'amber'}`}>{claimed ? 'Đang triển khai' : 'Chờ nhận'}</span>
          {legacySla ? <span className={`impl-pill ${legacySla === 'Quá hạn' ? 'impl-pill--red' : 'impl-pill--amber'}`}>{legacySla}</span> : null}
        </header>
        {handoff?.owner_name ? (
          <span className="impl-name-chip">
            <span className="impl-name-chip__avatar">{implInitials(handoff.owner_name)}</span>
            {handoff.owner_name}
          </span>
        ) : null}
        {pending && onFunnelChange ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() =>
              void mutate(async () => {
                const out = await claimLeadImplementation(token, leadId);
                onFunnelChange(out.funnel);
              }, 'Đã nhận case Triển khai')
            }
          >
            Nhận case
          </button>
        ) : null}
        {loadErr ? <p className="impl-error">{loadErr}</p> : null}
      </section>
    );
  }

  const taskPct = activeTasks.length ? Math.round((doneCount / activeTasks.length) * 100) : 0;
  const hourPct = plannedHours > 0 ? Math.min(100, Math.round((actualHours / plannedHours) * 100)) : 0;
  const marginPct = Number(planSnap?.plan?.cost_summary?.expected_margin_pct ?? 0) * 100;
  const marginVnd = Number(planSnap?.plan?.cost_summary?.expected_margin_vnd ?? 0);

  return (
    <section className="impl-ws" aria-label="Triển khai">
      <header className="impl-head">
        <strong className="impl-code">{project.project_code || 'Dự án'}</strong>
        <span className={`impl-pill impl-pill--${implProjectTone(project.status)}`}>{implProjectStatusLabel(project.status)}</span>
        {project.marketing_leader_name ? (
          <span className="impl-name-chip">
            <span className="impl-name-chip__avatar">{implInitials(project.marketing_leader_name)}</span>
            <span className="impl-ellipsis">{project.marketing_leader_name}</span>
          </span>
        ) : null}
      </header>

      <ol className="impl-steps" aria-label="Tiến trình triển khai">
        {IMPL_STEPS.map((step) => {
          const state = stepInfo.allDone || step.id < stepInfo.step ? 'done' : step.id === stepInfo.step ? 'current' : 'upcoming';
          return (
            <li key={step.id} className={`impl-steps__item is-${state}`}>
              <span className="impl-steps__dot">{state === 'done' ? '✓' : step.id}</span>
              <span className="impl-steps__label">{step.label}</span>
            </li>
          );
        })}
      </ol>

      <div className="impl-now">
        {actor ? <span className="impl-pill impl-pill--green">{actor.name ? `${actor.role} · ${actor.name}` : actor.role}</span> : null}
        <strong className="impl-now__what">{what}</strong>
        {sla ? <span className={`impl-pill ${sla === 'Quá hạn' ? 'impl-pill--red' : 'impl-pill--amber'}`}>{sla}</span> : null}
        <div className="impl-now__action">
          {snapshot?.can_accept ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void mutate(() => acceptLeadImplProject(token, leadId).then(() => undefined), 'Đã nhận Project')}>
              Nhận Project
            </button>
          ) : null}
          {snapshot?.can_ceo_assign && viewerCeo ? (
            <>
              <select aria-label="Marketing Leader" value={assignStaffId} onChange={(e) => setAssignStaffId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">Chọn Leader</option>
                {(snapshot.leader_candidates ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || assignStaffId === ''}
                onClick={() => void mutate(() => assignLeadImplProjectLeader(token, leadId, Number(assignStaffId)).then(() => undefined), 'Đã phân công Marketing Leader')}
              >
                Phân công
              </button>
            </>
          ) : null}
          {!planSnap?.plan && (caps?.can_create || caps?.can_edit) ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void mutate(() => createLeadImplPlanDraft(token, leadId).then(() => undefined), 'Đã tạo kế hoạch từ báo giá')}>
              Tạo kế hoạch
            </button>
          ) : null}
          {caps?.can_edit && versionId ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void onSubmit()}>
              Trình CEO
            </button>
          ) : null}
          {caps?.can_review && viewerCeo ? (
            <>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || !versionId} onClick={() => void mutate(() => approveLeadImplPlan(token, leadId, versionId!).then(() => undefined), 'CEO đã duyệt kế hoạch')}>
                Duyệt
              </button>
              <input aria-label="Lý do trả sửa" placeholder="Lý do trả sửa" value={returnComment} onChange={(e) => setReturnComment(e.target.value)} />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !versionId || !returnComment.trim()}
                onClick={() => void mutate(() => returnLeadImplPlan(token, leadId, versionId!, returnComment.trim()).then(() => undefined), 'Đã trả sửa kế hoạch')}
              >
                Trả sửa
              </button>
            </>
          ) : null}
          {taskSnap?.capabilities?.can_activate ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  setBusy(true);
                  try {
                    const out = await activateLeadImplTasks(token, leadId);
                    await refresh();
                    const warn = out.schedule_warnings?.[0];
                    onMessage?.(warn ? `Đã kích hoạt. ${warn}` : 'Đã kích hoạt việc triển khai');
                  } catch (err) {
                    onError?.(err instanceof Error ? err.message : 'Lỗi thao tác');
                  } finally {
                    setBusy(false);
                  }
                })()
              }
            >
              Kích hoạt
            </button>
          ) : null}
        </div>
      </div>
      {submitErrors.length ? (
        <ul className="impl-error">
          {submitErrors.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}

      <div className="impl-stats-board">
        <div className="impl-stats impl-stats--pair">
          <article className="impl-stat">
            <span className="impl-stat__label">Việc xong</span>
            <strong className="impl-stat__value">
              {doneCount}/{activeTasks.length}
            </strong>
            <span className="impl-bar">
              <span className="is-green" style={{ width: `${taskPct}%` }} />
            </span>
          </article>
          <article className="impl-stat">
            <span className="impl-stat__label">Giờ</span>
            <strong className="impl-stat__value">
              {implHours(actualHours)} / {implHours(plannedHours)}h
            </strong>
            <span className="impl-bar">
              <span style={{ width: `${hourPct}%` }} />
            </span>
          </article>
        </div>
        {showCost && planSnap?.plan?.cost_summary ? (
          <div className="impl-stats impl-stats--trio">
            <article className="impl-stat">
              <span className="impl-stat__label">Chi phí nội bộ</span>
              <span className="impl-stat__hint">theo giờ công</span>
              <strong className="impl-stat__value">{implVnd(planSnap.plan.cost_summary.total_cost_vnd)}</strong>
            </article>
            <article className="impl-stat">
              <span className="impl-stat__label">Giá báo khách</span>
              <strong className="impl-stat__value">{implVnd(planSnap.plan.quote_sell_total_vnd ?? planSnap.plan.cost_summary.quote_sell_total_vnd)}</strong>
            </article>
            <article className="impl-stat impl-stat--margin">
              <span className="impl-stat__label">Lợi nhuận dự kiến</span>
              <strong className="impl-stat__value">
                {new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(marginPct)}%
              </strong>
              <span className="impl-stat__sub">{implVnd(marginVnd)}</span>
            </article>
          </div>
        ) : null}
      </div>

      <div className="impl-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? 'is-on' : ''} onClick={() => chooseTab('tasks')}>
          Việc thực hiện ({activeTasks.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'plan'} className={tab === 'plan' ? 'is-on' : ''} onClick={() => chooseTab('plan')}>
          {planTabLabel}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'is-on' : ''} onClick={() => chooseTab('history')}>
          Lịch sử & Tùy chọn
        </button>
      </div>

      {tab === 'tasks' ? (
        <ImplWorkspaceTasks
          token={token}
          tasks={tasks}
          busy={busy}
          nowMs={nowMs}
          onBusy={setBusy}
          onChanged={refresh}
          onMessage={onMessage}
          onError={onError}
        />
      ) : null}
      {tab === 'plan' ? (
        <ImplWorkspacePlan
          token={token}
          leadId={leadId}
          versionId={versionId}
          rows={rows}
          canEdit={Boolean(caps?.can_edit)}
          busy={busy}
          proposal={planProposal}
          onRows={setRows}
          onSave={() => void onSave()}
          onApplyProposal={caps?.can_edit ? () => void onApplyProposal() : undefined}
          onMessage={onMessage}
          onError={onError}
        />
      ) : null}
      {tab === 'history' ? (
        <div className="impl-stack">
          {caps?.can_revise && versionId ? (
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void mutate(() => reviseLeadImplPlan(token, leadId, versionId).then(() => undefined), 'Đã tạo phiên bản mới để sửa')}>
              Bản mới
            </button>
          ) : null}
          {(planSnap?.plan?.versions.length ?? 0) > 0 ? (
            <table className="impl-history">
              <thead>
                <tr>
                  <th>Phiên bản</th>
                  <th>Trạng thái</th>
                  <th>Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {planSnap?.plan?.versions.map((item) => (
                  <tr key={item.id}>
                    <td>{implVersionTag(item.version_label) || '—'}</td>
                    <td>
                      <span className="impl-pill">{implVersionStatusLabel(item.status)}</span>
                    </td>
                    <td>{item.change_reason || item.review_comment || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {(snapshot?.invite_history.length ?? 0) > 0 ? (
            <ul className="impl-fold" style={{ listStyle: 'none', margin: 0 }}>
              {snapshot?.invite_history.map((invite) => (
                <li key={invite.id} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span className="impl-name-chip">
                    <span className="impl-name-chip__avatar">{implInitials(invite.staff_name)}</span>
                    {invite.staff_name || 'Nhân sự'}
                  </span>
                  <span className="impl-pill">{implInviteLabel(invite.status)}</span>
                  <span className="impl-subtle">{implDateLabel(invite.invited_at)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {caps?.can_request_change ? (
            <div className="impl-inline-actions">
              <input aria-label="Lý do thay đổi" placeholder="Lý do thay đổi" value={changeReason} onChange={(e) => setChangeReason(e.target.value)} />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !changeReason.trim()}
                onClick={() => void mutate(() => changeRequestLeadImplPlan(token, leadId, changeReason.trim()).then(() => undefined), 'Đã tạo yêu cầu thay đổi')}
              >
                Yêu cầu thay đổi
              </button>
            </div>
          ) : null}
          {planSnap?.plan?.effective_version_id ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => {
                void downloadLeadImplPlanXlsx(token, leadId, planSnap.plan!.effective_version_id!).catch((err) =>
                  onError?.(err instanceof Error ? err.message : 'Tải file thất bại'),
                );
              }}
            >
              Tải .xlsx
            </button>
          ) : null}
          {resolvedLifecycle ? (
            <Link className="impl-subtle-link" href={`/crm/service-delivery/${resolvedLifecycle}`}>
              Bàn giao dịch vụ
            </Link>
          ) : null}
        </div>
      ) : null}
      {loadErr ? <p className="impl-error">{loadErr}</p> : null}
    </section>
  );
}
