'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchMyImplTasks, type MyImplTaskRow } from '@/lib/api';
import { ImplTaskAssigneeActions } from '@/components/crm/ImplTaskAssigneeActions';
import {
  implHanIso,
  implKhTt,
  implSlotLabel,
  implTaskLate,
  implTaskStatusLabel,
  implTaskTone,
} from '@/lib/crm/impl-ui';
import './impl-workspace.css';

type MineFilter = 'all' | 'CHO_NHAN' | 'DANG_THUC_HIEN' | 'review';

function matches(task: MyImplTaskRow, filter: MineFilter): boolean {
  if (filter === 'CHO_NHAN') return task.status === 'CHO_NHAN';
  if (filter === 'DANG_THUC_HIEN') return task.status === 'DANG_THUC_HIEN';
  if (filter === 'review') return task.status === 'CHO_NGHIEM_THU' || task.status === 'CAN_SUA';
  return true;
}

export function ImplTaskMineSection({
  token,
  onMessage,
  onError,
}: {
  token: string;
  onMessage?: (m: string) => void;
  onError?: (m: string) => void;
}) {
  const [tasks, setTasks] = useState<MyImplTaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<MineFilter>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const out = await fetchMyImplTasks(token);
      setTasks(out.tasks ?? []);
      setLoadErr(null);
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : 'Không tải được việc triển khai');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const counts = useMemo(
    () => ({
      all: tasks.length,
      CHO_NHAN: tasks.filter((task) => task.status === 'CHO_NHAN').length,
      DANG_THUC_HIEN: tasks.filter((task) => task.status === 'DANG_THUC_HIEN').length,
      review: tasks.filter((task) => task.status === 'CHO_NGHIEM_THU' || task.status === 'CAN_SUA').length,
    }),
    [tasks],
  );
  const visible = tasks.filter((task) => matches(task, filter));

  return (
    <section className="impl-card" aria-label="Việc của tôi">
      <div className="impl-stats">
        <button type="button" className={`impl-stat ${filter === 'all' ? 'is-on' : ''}`} onClick={() => setFilter('all')}>
          <span className="impl-stat__label">Tổng việc</span>
          <strong className="impl-stat__value">{counts.all}</strong>
        </button>
        <button type="button" className={`impl-stat ${filter === 'CHO_NHAN' ? 'is-on' : ''}`} onClick={() => setFilter('CHO_NHAN')}>
          <span className="impl-stat__label">Chờ nhận</span>
          <strong className="impl-stat__value impl-stat__value--amber">{counts.CHO_NHAN}</strong>
        </button>
        <button type="button" className={`impl-stat ${filter === 'DANG_THUC_HIEN' ? 'is-on' : ''}`} onClick={() => setFilter('DANG_THUC_HIEN')}>
          <span className="impl-stat__label">Đang làm</span>
          <strong className="impl-stat__value impl-stat__value--blue">{counts.DANG_THUC_HIEN}</strong>
        </button>
        <button type="button" className={`impl-stat ${filter === 'review' ? 'is-on' : ''}`} onClick={() => setFilter('review')}>
          <span className="impl-stat__label">Chờ duyệt / Cần sửa</span>
          <strong className="impl-stat__value impl-stat__value--red">{counts.review}</strong>
        </button>
      </div>
      <div className="impl-filters" style={{ marginTop: 12 }}>
        {(
          [
            ['all', 'Tất cả'],
            ['CHO_NHAN', 'Chờ nhận'],
            ['DANG_THUC_HIEN', 'Đang làm'],
            ['review', 'Chờ duyệt / Cần sửa'],
          ] as Array<[MineFilter, string]>
        ).map(([id, label]) => (
          <button key={id} type="button" className={filter === id ? 'is-on' : ''} onClick={() => setFilter(id)}>
            {label}
          </button>
        ))}
      </div>
      {loading ? <p className="impl-empty">Đang tải…</p> : null}
      {loadErr ? <p className="impl-error">{loadErr}</p> : null}
      {!loading && !loadErr && !visible.length ? <p className="impl-empty">Chưa có việc được giao</p> : null}
      <div className="impl-stack" style={{ marginTop: 12 }}>
        {visible.map((task) => {
          const late = implTaskLate(task, nowMs) || Boolean(task.accept_overdue || task.review_overdue);
          const han = implHanIso(task);
          const planned = Number(task.planned_hours) || 0;
          const actual = Number(task.actual_hours) || 0;
          return (
            <article key={task.id} className={late ? 'impl-job is-late' : 'impl-job'}>
              <div className="impl-job__top">
                {task.project_code ? <span className="impl-pill impl-pill--green">{task.project_code}</span> : null}
                <strong className="impl-job__title">{task.title}</strong>
                <span className="impl-subtle">{implKhTt(planned, actual)}</span>
                <span className={`impl-pill impl-pill--${task.waiting ? 'muted' : implTaskTone(task.status)}`}>
                  {task.waiting ? 'Đang chờ' : implTaskStatusLabel(task.status)}
                </span>
                {task.late_risk ? <span className="impl-pill impl-pill--amber">Có nguy cơ trễ</span> : null}
                {implTaskLate(task, nowMs) ? <span className="impl-pill impl-pill--red">Trễ</span> : null}
              </div>
              <div className="impl-job__meta">
                <Link href={`/crm/leads/${task.lead_id}`}>{task.lead_name || `Lead #${task.lead_id}`}</Link>
                <span className="impl-subtle">Giao {implSlotLabel(task.activated_at)}</span>
                <span className="impl-subtle">Bắt đầu {implSlotLabel(task.scheduled_start_at)}</span>
                <span className="impl-subtle">Hạn {implSlotLabel(han)}</span>
              </div>
              <ImplTaskAssigneeActions
                token={token}
                taskId={task.id}
                capabilities={task.capabilities}
                busy={busy}
                onBusy={setBusy}
                onDone={(message) => {
                  onMessage?.(message);
                  void reload();
                }}
                onError={onError}
              />
            </article>
          );
        })}
      </div>
    </section>
  );
}
