'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  activateLeadImplTasks,
  fetchLeadImplTasks,
  reviewImplTaskSubmission,
  type LeadImplTaskRow,
  type LeadImplTasksSnapshot,
} from '@/lib/api';
import { ImplTaskAssigneeActions } from '@/components/crm/ImplTaskAssigneeActions';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import type { StoredStaffUser } from '@/lib/auth';
import { ImplFlowStepper } from '@/components/crm/ImplFlowStepper';

const STATUS_LABEL: Record<string, string> = {
  CHO_NHAN: 'Chờ nhận',
  DANG_THUC_HIEN: 'Đang thực hiện',
  CHO_NGHIEM_THU: 'Chờ nghiệm thu',
  CAN_SUA: 'Cần sửa',
  HOAN_THANH: 'Hoàn thành',
  HUY: 'Đã hủy',
};

function ImplTaskProgressSummary({ tasks }: { tasks: LeadImplTaskRow[] }) {
  const active = tasks.filter((t) => t.status !== 'HUY');
  const done = active.filter((t) => t.status === 'HOAN_THANH').length;
  const total = active.length || 1;
  const planned = active.reduce((s, t) => s + (Number(t.planned_hours) || 0), 0);
  const actual = active.reduce((s, t) => s + (Number(t.actual_hours) || 0), 0);
  const taskPct = Math.round((done / total) * 100);
  const hourPct = planned > 0 ? Math.min(100, Math.round((actual / planned) * 100)) : 0;
  return (
    <div className="impl-progress-summary">
      <div>
        <span className="muted">Việc xong</span>
        <div className="impl-wl-bar" title={`${done}/${total}`}>
          <span className="impl-wl-bar__fill impl-wl-bar__fill--ok" style={{ width: `${taskPct}%` }} />
          <span className="impl-wl-bar__label">
            {done}/{total}
          </span>
        </div>
      </div>
      <div>
        <span className="muted">Giờ TT / KH</span>
        <div className="impl-wl-bar" title={`${actual}h / ${planned}h`}>
          <span className="impl-wl-bar__fill" style={{ width: `${hourPct}%` }} />
          <span className="impl-wl-bar__label">
            {actual}h / {planned}h
          </span>
        </div>
      </div>
    </div>
  );
}

function kpiBadges(t: LeadImplTaskRow): string[] {
  const out: string[] = [];
  if (t.kpi_first_submit_on_time === true) out.push('Nộp đúng hạn');
  if (t.kpi_first_submit_on_time === false) out.push('Nộp trễ');
  if (t.kpi_first_review_pass === true) out.push('Pass lần 1');
  if (t.kpi_first_review_pass === false) out.push('Trả sửa trước pass');
  if (t.kpi_accepted_on_time === true) out.push('Nghiệm thu đúng hạn');
  if (t.kpi_accepted_on_time === false) out.push('Nghiệm thu trễ');
  return out;
}

export function ImplTaskCard({
  token,
  leadId,
  user,
  onMessage,
  onError,
}: {
  token: string;
  leadId: number;
  user: StoredStaffUser | null;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [snap, setSnap] = useState<LeadImplTasksSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [returnReason, setReturnReason] = useState<Record<number, string>>({});

  const viewerCeo = Boolean(user && (isCeoPosition(user) || isSuperAdmin(user)));

  const reload = useCallback(async () => {
    try {
      const out = await fetchLeadImplTasks(token, leadId);
      setSnap(out);
      setLoadErr(null);
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : 'Không tải được danh sách việc');
    }
  }, [token, leadId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const groups = useMemo(() => {
    const tasks = snap?.tasks ?? [];
    const map = new Map<string, LeadImplTaskRow[]>();
    for (const t of tasks) {
      const g = t.group_code ?? 'Khác';
      const list = map.get(g) ?? [];
      list.push(t);
      map.set(g, list);
    }
    return [...map.entries()];
  }, [snap]);

  const activationLabel = useMemo(() => {
    const sla = snap?.activation_sla;
    if (!sla || sla.state === 'n/a') return null;
    const labels: Record<string, string> = {
      on_time: 'Kích hoạt đúng SLA',
      late: 'Kích hoạt quá hạn SLA',
      pending: 'Chưa kích hoạt (trong SLA)',
      overdue: 'Chưa kích hoạt — quá hạn SLA',
    };
    return labels[sla.state] ?? sla.state;
  }, [snap]);

  async function run(fn: () => Promise<void>, okMsg: string) {
    setBusy(true);
    try {
      await fn();
      await reload();
      onMessage?.(okMsg);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lỗi thao tác');
    } finally {
      setBusy(false);
    }
  }

  if (loadErr) {
    return (
      <div className="page-card">
        <h3 className="page-card__title">Triển khai — Việc thực hiện</h3>
        <p className="text-danger">{loadErr}</p>
      </div>
    );
  }

  const canActivate = Boolean(snap?.capabilities?.can_activate);
  const activated = Boolean(snap?.project?.tasks_activated_at);

  return (
    <div className="page-card impl-trienkhai-card">
      <ImplFlowStepper current="D" />
      <div className="page-card__head" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 className="page-card__title impl-trienkhai-card__title">Triển khai — Việc thực hiện</h3>
        {activationLabel ? (
          <span
            className={`crm-badge ${
              snap?.activation_sla?.state === 'overdue' || snap?.activation_sla?.state === 'late'
                ? 'crm-badge--warn'
                : snap?.activation_sla?.state === 'pending'
                  ? 'crm-badge--muted'
                  : 'crm-badge--ok'
            }`}
          >
            {activationLabel}
          </span>
        ) : null}
        {canActivate ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void run(() => activateLeadImplTasks(token, leadId).then(() => undefined), 'Đã kích hoạt việc triển khai')}>
            Kích hoạt việc từ kế hoạch
          </button>
        ) : null}
      </div>

      {!activated ? (
        <p className="text-muted">Chưa kích hoạt việc. Marketing Leader kích hoạt trong 1 giờ làm việc sau khi CEO duyệt kế hoạch.</p>
      ) : null}

      {activated && snap?.tasks?.length ? (
        <ImplTaskProgressSummary tasks={snap.tasks} />
      ) : null}

      {groups.map(([group, tasks]) => (
        <div key={group} style={{ marginTop: 16 }}>
          <h4 style={{ margin: '8px 0' }}>{group}</h4>
          <div className="table-responsive">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th>Việc</th>
                  <th>Trạng thái</th>
                  <th>Deadline</th>
                  <th>Kế hoạch / Thực tế (h)</th>
                  <th>KPI</th>
                  <th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((t) => {
                  const pending = t.submissions?.find((s) => s.review_status === 'pending');
                  return (
                    <tr key={t.id}>
                      <td>
                        <div>{t.title}</div>
                        {t.assignee_name ? (
                          <small className="text-muted">
                            {t.assignee_name}
                            {t.assignee_is_ai ? (
                              <span className="crm-badge" style={{ marginLeft: 6, background: '#e0f2fe', color: '#0369a1' }}>
                                AI
                              </span>
                            ) : null}
                          </small>
                        ) : null}
                        {t.accept_overdue ? <div className="text-warning">⚠ Quá hạn nhận việc</div> : null}
                        {t.review_overdue ? <div className="text-warning">⚠ Quá hạn duyệt nghiệm thu</div> : null}
                      </td>
                      <td>{STATUS_LABEL[t.status] ?? t.status}</td>
                      <td>{t.deadline ?? '—'}</td>
                      <td>
                        {t.planned_hours ?? '—'} / {t.actual_hours ?? 0}
                      </td>
                      <td>
                        {kpiBadges(t).map((b) => (
                          <span key={b} className="crm-badge crm-badge--muted" style={{ marginRight: 4 }}>
                            {b}
                          </span>
                        ))}
                      </td>
                      <td>
                        <ImplTaskAssigneeActions
                          token={token}
                          taskId={t.id}
                          capabilities={t.capabilities}
                          busy={busy}
                          onBusy={setBusy}
                          onDone={(msg) => void run(() => Promise.resolve(), msg)}
                          onError={(m) => onError?.(m)}
                        />
                        {t.capabilities?.can_review && pending ? (
                          <div style={{ marginTop: 6 }}>
                            <div className="text-muted">Bản v{pending.version_no}</div>
                            <button type="button" className="btn btn-success btn-xs" disabled={busy} onClick={() => void run(() => reviewImplTaskSubmission(token, t.id, pending.id, 'accept').then(() => undefined), 'Đã nghiệm thu')}>
                              Duyệt
                            </button>
                            <textarea className="form-control form-control-sm" rows={2} placeholder="Lý do trả về (bắt buộc)" value={returnReason[t.id] ?? ''} onChange={(e) => setReturnReason((p) => ({ ...p, [t.id]: e.target.value }))} />
                            <button
                              type="button"
                              className="btn btn-outline-danger btn-xs"
                              disabled={busy}
                              onClick={() =>
                                void run(
                                  () => reviewImplTaskSubmission(token, t.id, pending.id, 'return', returnReason[t.id]).then(() => undefined),
                                  'Đã trả về',
                                )
                              }
                            >
                              Trả về
                            </button>
                          </div>
                        ) : null}
                        {(t.submissions?.length ?? 0) > 0 ? (
                          <details style={{ marginTop: 8 }}>
                            <summary>Lịch sử nộp ({t.submissions?.length})</summary>
                            <ul className="list-unstyled" style={{ fontSize: 12 }}>
                              {t.submissions?.map((s) => (
                                <li key={s.id}>
                                  v{s.version_no} — {s.review_status}
                                  {s.return_reason ? `: ${s.return_reason}` : ''}
                                </li>
                              ))}
                            </ul>
                          </details>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      {viewerCeo && activated && !groups.length ? <p className="text-muted">Không có việc.</p> : null}
    </div>
  );
}