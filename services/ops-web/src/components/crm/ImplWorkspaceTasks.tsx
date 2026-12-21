'use client';

import { useMemo, useState } from 'react';
import { openImplTaskAttachment, reviewImplTaskSubmission, type LeadImplTaskRow, type LeadImplTaskSubmission } from '@/lib/api';
import { ImplTaskAssigneeActions } from '@/components/crm/ImplTaskAssigneeActions';
import {
  implExecStatusLabel,
  implGroupLabel,
  implGroupRank,
  implHanIso,
  implInitials,
  implKhTt,
  implReviewLabel,
  implSlotLabel,
  implTaskLate,
  implTaskRollup,
  implTaskTone,
  implTimeline,
} from '@/lib/crm/impl-ui';

function kpiPills(task: LeadImplTaskRow): Array<{ label: string; tone: 'green' | 'red' }> {
  const out: Array<{ label: string; tone: 'green' | 'red' }> = [];
  if (task.kpi_first_submit_on_time === true) out.push({ label: 'Nộp đúng hạn', tone: 'green' });
  if (task.kpi_first_submit_on_time === false) out.push({ label: 'Nộp trễ', tone: 'red' });
  if (task.kpi_first_review_pass === true) out.push({ label: 'Pass lần 1', tone: 'green' });
  if (task.kpi_first_review_pass === false) out.push({ label: 'Trả sửa', tone: 'red' });
  if (task.kpi_accepted_on_time === true) out.push({ label: 'NT đúng hạn', tone: 'green' });
  if (task.kpi_accepted_on_time === false) out.push({ label: 'NT trễ', tone: 'red' });
  return out;
}

export function ImplWorkspaceTasks({
  token,
  tasks,
  busy,
  nowMs,
  onBusy,
  onChanged,
  onMessage,
  onError,
}: {
  token: string;
  tasks: LeadImplTaskRow[];
  busy: boolean;
  nowMs: number;
  onBusy: (value: boolean) => void;
  onChanged: () => Promise<void>;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const groups = useMemo(() => {
    const map = new Map<string, LeadImplTaskRow[]>();
    for (const task of tasks) {
      const label = implGroupLabel(task.group_code);
      const list = map.get(label) ?? [];
      list.push(task);
      map.set(label, list);
    }
    return [...map.entries()].sort((a, b) => implGroupRank(a[0]) - implGroupRank(b[0]));
  }, [tasks]);

  const rollup = useMemo(() => implTaskRollup(tasks, nowMs), [tasks, nowMs]);
  const timeline = useMemo(() => implTimeline(tasks, nowMs), [tasks, nowMs]);

  if (!tasks.length) return <p className="impl-empty">Chưa có việc</p>;

  return (
    <div className="impl-stack">
      <div className="impl-counts">
        <span className="impl-pill">{rollup.total} việc</span>
        {rollup.counts.map((item) => (
          <span key={item.key} className="impl-pill">
            {item.label} {item.count}
          </span>
        ))}
        <span className={`impl-pill ${rollup.late ? 'impl-pill--red' : ''}`}>Trễ {rollup.late}</span>
      </div>
      {timeline.sequence.some((item) => item.after) ? (
        <div className="impl-tl__links">
          {timeline.sequence
            .filter((item) => item.after)
            .map((item) => (
              <span key={`${item.order}-${item.title}`}>
                {item.order}. {item.title} sau {item.after}
              </span>
            ))}
        </div>
      ) : null}
      {timeline.rows.length ? (
        <div className="impl-tl" style={{ ['--days' as string]: timeline.days.length }}>
          <div className="impl-tl__row impl-tl__head">
            <span />
            {timeline.days.map((day) => (
              <span key={day.ymd}>{day.label}</span>
            ))}
          </div>
          {timeline.rows.map((person) => (
            <div key={person.name} className="impl-tl__row">
              <span className="impl-ellipsis">{person.name}</span>
              {person.cells.map((bars, index) => (
                <span key={timeline.days[index]?.ymd ?? index} className="impl-tl__track">
                  {bars.map((bar) => (
                    <i
                      key={`${bar.order}-${bar.title}`}
                      className={bar.late ? 'impl-tl__bar is-late' : bar.waiting ? 'impl-tl__bar is-wait' : 'impl-tl__bar'}
                      style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                      title={bar.order ? `${bar.order}. ${bar.title}` : bar.title}
                    />
                  ))}
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : null}
      {groups.map(([label, groupTasks]) => (
        <details key={label} className="impl-group" open>
          <summary>
            {label}
            <span className="impl-pill">{groupTasks.length}</span>
          </summary>
          <div className="impl-group__body">
            {groupTasks.map((task) => (
              <TaskRow
                key={task.id}
                token={token}
                task={task}
                busy={busy}
                nowMs={nowMs}
                onBusy={onBusy}
                onChanged={onChanged}
                onMessage={onMessage}
                onError={onError}
              />
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

function TaskRow({
  token,
  task,
  busy,
  nowMs,
  onBusy,
  onChanged,
  onMessage,
  onError,
}: {
  token: string;
  task: LeadImplTaskRow;
  busy: boolean;
  nowMs: number;
  onBusy: (value: boolean) => void;
  onChanged: () => Promise<void>;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reason, setReason] = useState('');
  const pending = task.submissions?.find((item) => item.review_status === 'pending');
  const submissions = [...(task.submissions ?? [])].sort((a, b) => b.version_no - a.version_no);
  const latest = submissions[0];
  const earlier = submissions.slice(1);
  const progressLogs = (task.logs ?? []).filter((item) => item.log_type === 'hours' || item.log_type === 'progress' || item.log_type === 'blocker');
  const waiting = Boolean(task.waiting);
  const late = implTaskLate(task, nowMs) || Boolean(task.accept_overdue || task.review_overdue);
  const han = implHanIso(task);
  const planned = Number(task.planned_hours) || 0;
  const actual = Number(task.actual_hours) || 0;

  async function review(decision: 'accept' | 'return') {
    if (!pending) return;
    onBusy(true);
    try {
      await reviewImplTaskSubmission(token, task.id, pending.id, decision, decision === 'return' ? reason : undefined);
      setReviewOpen(false);
      setReason('');
      onMessage?.(decision === 'accept' ? 'Đã nghiệm thu' : 'Đã trả về');
      await onChanged();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lỗi thao tác');
    } finally {
      onBusy(false);
    }
  }

  return (
    <article className={late ? 'impl-task is-late' : waiting ? 'impl-task is-wait' : 'impl-task'}>
      <div className="impl-task__top">
        <strong className="impl-ellipsis">{task.title}</strong>
        <span className="impl-subtle">{implKhTt(planned, actual)}</span>
        <span className={`impl-pill impl-pill--${waiting ? 'muted' : implTaskTone(task.status)}`}>
          {waiting ? 'Đang chờ' : implExecStatusLabel(task.status)}
        </span>
        {task.late_risk ? <span className="impl-pill impl-pill--amber">Có nguy cơ trễ</span> : null}
        {implTaskLate(task, nowMs) ? <span className="impl-pill impl-pill--red">Trễ</span> : null}
      </div>
      <div className="impl-task__meta">
        {task.assignee_name ? (
          <span className="impl-name-chip">
            <span className="impl-name-chip__avatar">{implInitials(task.assignee_name)}</span>
            <span className="impl-ellipsis">{task.assignee_name}</span>
            {task.assignee_is_ai ? <span className="impl-pill impl-pill--blue" style={{ marginLeft: 4, fontSize: '0.7rem' }}>AI</span> : null}
          </span>
        ) : null}
        <span className="impl-subtle">Giao {implSlotLabel(task.activated_at)}</span>
        <span className="impl-subtle">Bắt đầu {implSlotLabel(task.scheduled_start_at)}</span>
        <span className={implTaskLate(task, nowMs) ? 'impl-subtle is-over' : 'impl-subtle'}>Hạn {implSlotLabel(han)}</span>
        {kpiPills(task).map((pill) => (
          <span key={pill.label} className={`impl-pill impl-pill--${pill.tone}`}>
            {pill.label}
          </span>
        ))}
        <ImplTaskAssigneeActions
          token={token}
          taskId={task.id}
          capabilities={task.capabilities}
          busy={busy}
          onBusy={onBusy}
          onDone={(message) => {
            onMessage?.(message);
            void onChanged();
          }}
          onError={onError}
        />
        {task.capabilities?.can_review && pending ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setReviewOpen((open) => !open)}>
            Nghiệm thu
          </button>
        ) : null}
      </div>
      {task.capabilities?.can_review && latest ? (
        <SubmissionView token={token} taskId={task.id} item={latest} />
      ) : null}
      {reviewOpen && pending ? (
        <div className="impl-actions__drawer">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void review('accept')}>
            Duyệt
          </button>
          <label className="impl-field">
            Lý do trả
            <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button type="button" className="btn btn-danger btn-sm" disabled={busy || !reason.trim()} onClick={() => void review('return')}>
            Trả sửa
          </button>
        </div>
      ) : null}
      {earlier.length ? (
        <details className="impl-fold">
          <summary>Phiên bản trước ({earlier.length})</summary>
          {earlier.map((item) => (
            <SubmissionView key={item.id} token={token} taskId={task.id} item={item} />
          ))}
        </details>
      ) : null}
      {progressLogs.length ? (
        <ul className="impl-log">
          {progressLogs.map((item) => (
            <li key={item.id}>
              <span className="impl-subtle">{implSlotLabel(item.created_at)}</span>
              {item.staff_name ? <span>{item.staff_name}</span> : null}
              {item.hours != null && item.hours > 0 ? <span className="impl-pill">{item.hours}h</span> : null}
              {item.note ? <span>{item.note}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function SubmissionView({
  token,
  taskId,
  item,
}: {
  token: string;
  taskId: number;
  item: LeadImplTaskSubmission;
}) {
  const links = item.evidence_links ?? [];
  const files = item.attachments ?? [];
  return (
    <div className="impl-evidence">
      <div className="impl-inline-actions">
        <span className="impl-pill">v{item.version_no}</span>
        <span className="impl-subtle">{implSlotLabel(item.submitted_at)}</span>
        <span className={`impl-pill impl-pill--${item.review_status === 'pending' ? 'amber' : item.review_status === 'accepted' || item.review_status === 'accept' ? 'green' : 'red'}`}>
          {implReviewLabel(item.review_status)}
        </span>
      </div>
      {item.evidence_note ? <p>{item.evidence_note}</p> : null}
      {links.map((link) => (
        <a key={link} href={link} target="_blank" rel="noreferrer">
          {link}
        </a>
      ))}
      {files.map((file, index) => (
        <button
          key={`${file.name ?? 'file'}-${index}`}
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void openImplTaskAttachment(token, taskId, item.id, index)}
        >
          {file.name || 'Tệp'}
        </button>
      ))}
      {item.return_reason ? <span>{item.return_reason}</span> : null}
    </div>
  );
}
