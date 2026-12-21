'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchCrmImplConfig,
  fetchCrmStaffQuoteRoles,
  fetchCrmStaffWorkload,
  fetchCrmStaffWorkloadDetail,
  patchCrmImplConfig,
  type CrmStaffWorkloadRow,
} from '@/lib/api';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import type { StoredStaffUser } from '@/lib/auth';
import {
  implDayLabel,
  implInitials,
  implSlotLabel,
  implKhTt,
  implTaskStatusLabel,
  implTaskTone,
  implWorkloadLabel,
  implWorkloadTone,
} from '@/lib/crm/impl-ui';
import '@/components/crm/impl-workspace.css';

const STATUS_ORDER = ['ranh', 'vua', 'ban', 'qua_tai'] as const;

function monthDefault(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .slice(0, 7);
}

export function StaffWorkloadTab({ token, user }: { token: string; user: StoredStaffUser | null }) {
  const [month, setMonth] = useState(monthDefault);
  const [roleId, setRoleId] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [roles, setRoles] = useState<Array<{ role_id: string; role_name: string }>>([]);
  const [rows, setRows] = useState<CrmStaffWorkloadRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [drawerStaffId, setDrawerStaffId] = useState<number | null>(null);
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof fetchCrmStaffWorkloadDetail>> | null>(null);
  const [threshEdit, setThreshEdit] = useState({ free: '2', medium: '4', busy: '6' });
  const [savingThresh, setSavingThresh] = useState(false);

  const showSalary = Boolean(user && (isCeoPosition(user) || isSuperAdmin(user)));
  const canEditThresh = showSalary;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [wl, cfg] = await Promise.all([
        fetchCrmStaffWorkload(token, { month, role_id: roleId || undefined }),
        fetchCrmImplConfig(token),
      ]);
      setRows(wl.rows ?? []);
      setThreshEdit({
        free: String(wl.thresholds?.free_max_tasks ?? cfg.workload_free_max_tasks ?? 2),
        medium: String(wl.thresholds?.medium_max_tasks ?? cfg.workload_medium_max_tasks ?? 4),
        busy: String(wl.thresholds?.busy_max_tasks ?? cfg.workload_busy_max_tasks ?? 6),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được lượng việc');
    } finally {
      setLoading(false);
    }
  }, [token, month, roleId]);

  useEffect(() => {
    void fetchCrmStaffQuoteRoles(token).then((out) =>
      setRoles((out.roles ?? []).map((role) => ({ role_id: role.role_id, role_name: role.role_name }))),
    );
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (drawerStaffId == null) {
      setDetail(null);
      return;
    }
    void fetchCrmStaffWorkloadDetail(token, drawerStaffId, month)
      .then(setDetail)
      .catch(() => setDetail(null));
  }, [token, drawerStaffId, month]);

  const named = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => row.name.toLowerCase().includes(q));
  }, [rows, query]);

  const counts = useMemo(() => {
    const base = { all: named.length, ranh: 0, vua: 0, ban: 0, qua_tai: 0 };
    for (const row of named) {
      if (row.workload_status in base) base[row.workload_status] += 1;
    }
    return base;
  }, [named]);

  const visible = status ? named.filter((row) => row.workload_status === status) : named;
  const drawerRow = rows.find((row) => row.staff_id === drawerStaffId) ?? null;

  function roleName(row: CrmStaffWorkloadRow): string {
    const id = row.role_id ?? row.quote_role_id;
    if (!id) return '—';
    return roles.find((role) => role.role_id === id)?.role_name || '—';
  }

  function toggleStatus(next: string) {
    setStatus((current) => (current === next ? '' : next));
  }

  async function onSaveThresholds() {
    if (!canEditThresh) return;
    setSavingThresh(true);
    try {
      await patchCrmImplConfig(token, {
        workload_free_max_tasks: Number(threshEdit.free),
        workload_medium_max_tasks: Number(threshEdit.medium),
        workload_busy_max_tasks: Number(threshEdit.busy),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu ngưỡng thất bại');
    } finally {
      setSavingThresh(false);
    }
  }

  return (
    <div className="impl-stack">
      <div className="impl-stats">
        <button type="button" className={`impl-stat ${status === '' ? 'is-on' : ''}`} onClick={() => setStatus('')}>
          <span className="impl-stat__label">Tổng nhân sự</span>
          <strong className="impl-stat__value">{counts.all}</strong>
        </button>
        {STATUS_ORDER.map((key) => (
          <button key={key} type="button" className={`impl-stat ${status === key ? 'is-on' : ''}`} onClick={() => toggleStatus(key)}>
            <span className="impl-stat__label">{implWorkloadLabel(key)}</span>
            <strong className={`impl-stat__value impl-stat__value--${implWorkloadTone(key)}`}>{counts[key]}</strong>
          </button>
        ))}
      </div>
      <div className="impl-toolbar">
        <input aria-label="Tìm nhân sự" placeholder="Tìm nhân sự" value={query} onChange={(e) => setQuery(e.target.value)} />
        <input type="month" aria-label="Tháng" value={month} onChange={(e) => setMonth(e.target.value)} />
        <select aria-label="Vai trò" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          <option value="">Mọi vai trò</option>
          {roles.map((role) => (
            <option key={role.role_id} value={role.role_id}>
              {role.role_name || '—'}
            </option>
          ))}
        </select>
        <select aria-label="Trạng thái" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Mọi trạng thái</option>
          {STATUS_ORDER.map((key) => (
            <option key={key} value={key}>
              {implWorkloadLabel(key)}
            </option>
          ))}
        </select>
        {canEditThresh ? (
          <div className="impl-thresh__row">
            <span>
              Rảnh 0–
              <input
                aria-label="Rảnh tối đa"
                inputMode="numeric"
                value={threshEdit.free}
                onChange={(e) => setThreshEdit((prev) => ({ ...prev, free: e.target.value }))}
              />
            </span>
            <span>
              Vừa {Number(threshEdit.free) + 1}–
              <input
                aria-label="Vừa tối đa"
                inputMode="numeric"
                value={threshEdit.medium}
                onChange={(e) => setThreshEdit((prev) => ({ ...prev, medium: e.target.value }))}
              />
            </span>
            <span>
              Bận {Number(threshEdit.medium) + 1}–
              <input
                aria-label="Bận tối đa"
                inputMode="numeric"
                value={threshEdit.busy}
                onChange={(e) => setThreshEdit((prev) => ({ ...prev, busy: e.target.value }))}
              />
            </span>
            <span>Quá tải ≥ {Number(threshEdit.busy) + 1}</span>
            <button type="button" className="btn btn-sm" disabled={savingThresh} onClick={() => void onSaveThresholds()}>
              Lưu
            </button>
          </div>
        ) : null}
      </div>
      {loading ? <p className="impl-empty">Đang tải…</p> : null}
      {error ? <p className="impl-error">{error}</p> : null}
      <div className="impl-table-wrap">
        <table className="impl-table">
          <thead>
            <tr>
              <th>Nhân viên</th>
              <th>Việc đang mở</th>
              <th>Trạng thái</th>
              <th>KH / TT</th>
              <th className="impl-num">Dự án</th>
              <th className="impl-num">Quá hạn</th>
              {showSalary ? (
                <>
                  <th className="impl-num">Lương</th>
                  <th className="impl-num">Chi phí</th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={showSalary ? 8 : 6} className="impl-empty">
                  Chưa có nhân sự
                </td>
              </tr>
            ) : (
              visible.map((row) => {
                const tone = implWorkloadTone(row.workload_status);
                const openCount =
                  row.open_task_count ??
                  row.tasks.cho_nhan + row.tasks.dang_lam + row.tasks.cho_nghiem_thu + row.tasks.can_sua;
                return (
                  <tr key={row.staff_id} className="impl-row" onClick={() => setDrawerStaffId(row.staff_id)}>
                    <td>
                      <span className="impl-person">
                        <span className="impl-avatar">{implInitials(row.name)}</span>
                        <span>
                          <span className="impl-person__name">{row.name}</span>
                          <span className="impl-pill" style={{ marginLeft: 6 }}>
                            {roleName(row)}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td>
                      <div className="impl-open">
                        <strong>{openCount}</strong>
                        <span>việc đang mở</span>
                      </div>
                      <span className="impl-pills">
                        {row.tasks.cho_nhan ? <span className="impl-pill impl-pill--amber">Chờ {row.tasks.cho_nhan}</span> : null}
                        {row.tasks.dang_lam ? <span className="impl-pill impl-pill--blue">Làm {row.tasks.dang_lam}</span> : null}
                        {row.tasks.cho_nghiem_thu ? <span className="impl-pill impl-pill--amber">Duyệt {row.tasks.cho_nghiem_thu}</span> : null}
                        {row.tasks.can_sua ? <span className="impl-pill impl-pill--red">Sửa {row.tasks.can_sua}</span> : null}
                      </span>
                    </td>
                    <td>
                      <span className={`impl-pill impl-pill--${tone}`}>{implWorkloadLabel(row.workload_status)}</span>
                    </td>
                    <td className="impl-subtle">{implKhTt(row.planned_hours, row.actual_hours)}</td>
                    <td className="impl-num">
                      <span className="impl-pill">{row.projects_count}</span>
                    </td>
                    <td className="impl-num">
                      {row.tasks.overdue > 0 ? <span className="impl-pill impl-pill--red">{row.tasks.overdue}</span> : 0}
                    </td>
                    {showSalary ? (
                      <>
                        <td className="impl-num">{row.monthly_salary_vnd?.toLocaleString('vi-VN') ?? '—'}</td>
                        <td className="impl-num">{row.actual_cost_vnd?.toLocaleString('vi-VN') ?? '—'}</td>
                      </>
                    ) : null}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {drawerStaffId != null ? (
        <>
          <button type="button" className="impl-drawer-backdrop" aria-label="Đóng" onClick={() => setDrawerStaffId(null)} />
          <aside className="impl-drawer" role="dialog" aria-label={drawerRow?.name || 'Chi tiết'}>
            <header className="impl-head">
              <span className="impl-person">
                <span className="impl-avatar">{implInitials(drawerRow?.name)}</span>
                <strong>{drawerRow?.name || 'Nhân sự'}</strong>
                {drawerRow ? (
                  <span className={`impl-pill impl-pill--${implWorkloadTone(drawerRow.workload_status)}`}>
                    {implWorkloadLabel(drawerRow.workload_status)}
                  </span>
                ) : null}
              </span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDrawerStaffId(null)}>
                Đóng
              </button>
            </header>
            {!detail ? <p className="impl-empty">Đang tải…</p> : null}
            {detail ? (
              <>
                <h4>Dự án</h4>
                <div className="impl-stack">
                  {detail.projects.length === 0 ? <p className="impl-empty">Chưa có dự án</p> : null}
                  {detail.projects.map((project, index) => (
                    <Link key={`${project.lead_id}-${index}`} className="impl-link-row" href={`/crm/leads/${project.lead_id}`}>
                      <span className="impl-pill">{project.project_code || 'DA'}</span>
                      <span>{project.lead_name}</span>
                      <span className="impl-subtle">{project.role === 'marketing_leader' ? 'Leader' : 'Thực hiện'}</span>
                    </Link>
                  ))}
                </div>
                <h4>Lịch</h4>
                {detail.ranh_tu ? <p className="impl-subtle">Rảnh từ {implSlotLabel(detail.ranh_tu)}</p> : null}
                <div className="impl-dayload">
                  {(detail.schedule_days ?? []).map((day) => {
                    const cap = day.capacity_hours || 1;
                    const pct = Math.max(0, Math.min(100, (day.booked_hours / cap) * 100));
                    const [, month, date] = day.date.split('-');
                    return (
                      <div key={day.date} className="impl-dayload__row">
                        <span>{date}/{month}</span>
                        <span className="impl-dayload__track">
                          <i className={pct >= 100 ? 'impl-dayload__fill is-full' : 'impl-dayload__fill'} style={{ width: `${pct}%` }} />
                        </span>
                        <span>
                          {day.booked_hours}/{day.capacity_hours}h
                        </span>
                      </div>
                    );
                  })}
                </div>
                <h4>Việc</h4>
                <p className="impl-subtle">
                  {detail.month} · {implKhTt(detail.month_planned_hours ?? drawerRow?.planned_hours ?? 0, detail.month_actual_hours ?? drawerRow?.actual_hours ?? 0)}
                  {detail.open_task_count != null ? ` · ${detail.open_task_count} việc đang mở` : ''}
                </p>
                <div className="impl-stack">
                  {detail.tasks.length === 0 ? <p className="impl-empty">Chưa có việc</p> : null}
                  {detail.tasks.map((task) => (
                    <Link key={task.id} className="impl-link-row" href={`/crm/leads/${task.lead_id}`}>
                      <strong>{task.title}</strong>
                      <span className="impl-pill">{task.project_code || 'DA'}</span>
                      <span className={`impl-pill impl-pill--${implTaskTone(task.status)}`}>{implTaskStatusLabel(task.status)}</span>
                      <span className="impl-subtle">{implDayLabel(task.deadline)}</span>
                      <span className="impl-subtle">{implKhTt(task.planned_hours, task.actual_hours)}</span>
                      {task.overdue ? <span className="impl-pill impl-pill--red">Quá hạn</span> : null}
                    </Link>
                  ))}
                </div>
              </>
            ) : null}
          </aside>
        </>
      ) : null}
    </div>
  );
}
