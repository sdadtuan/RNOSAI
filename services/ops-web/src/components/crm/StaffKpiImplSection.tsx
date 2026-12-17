'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchStaffImplKpi, type StaffImplKpiRow } from '@/lib/api';
import { implAvg, implHours, implInitials, implPctTone } from '@/lib/crm/impl-ui';
import './impl-workspace.css';

function monthDefault(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .slice(0, 7);
}

function pctText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(value)}%`;
}

export function StaffKpiImplSection({ token }: { token: string }) {
  const [month, setMonth] = useState(monthDefault);
  const [rows, setRows] = useState<StaffImplKpiRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const out = await fetchStaffImplKpi(token, { month });
      setRows(out.rows ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tải KPI Triển khai thất bại');
    } finally {
      setLoading(false);
    }
  }, [token, month]);

  useEffect(() => {
    void load();
  }, [load]);

  const summary = useMemo(() => {
    const planned = rows.reduce((sum, row) => sum + (Number(row.planned_hours) || 0), 0);
    const actual = rows.reduce((sum, row) => sum + (Number(row.actual_hours) || 0), 0);
    return {
      submit: implAvg(rows.map((row) => row.on_time_submit_pct)),
      pass: implAvg(rows.map((row) => row.first_pass_pct)),
      review: implAvg(rows.map((row) => row.review_sla_pct)),
      actual,
      planned,
    };
  }, [rows]);

  return (
    <section className="kpi-page__section impl-card" aria-label="KPI triển khai">
      <header className="impl-kpi-section__head">
        <h3>Triển khai</h3>
        <input type="month" aria-label="Tháng" value={month} onChange={(e) => setMonth(e.target.value)} />
      </header>
      <div className="impl-stats" style={{ marginTop: 12 }}>
        <article className="impl-stat">
          <span className="impl-stat__label">Nộp đúng hạn</span>
          <strong className={`impl-stat__value impl-stat__value--${implPctTone(summary.submit)}`}>{pctText(summary.submit)}</strong>
        </article>
        <article className="impl-stat">
          <span className="impl-stat__label">Pass lần 1</span>
          <strong className={`impl-stat__value impl-stat__value--${implPctTone(summary.pass)}`}>{pctText(summary.pass)}</strong>
        </article>
        <article className="impl-stat">
          <span className="impl-stat__label">Review SLA</span>
          <strong className={`impl-stat__value impl-stat__value--${implPctTone(summary.review)}`}>{pctText(summary.review)}</strong>
        </article>
        <article className="impl-stat">
          <span className="impl-stat__label">Giờ TT / KH</span>
          <strong className="impl-stat__value">
            {implHours(summary.actual)} / {implHours(summary.planned)}h
          </strong>
        </article>
      </div>
      {loading ? <p className="impl-empty">Đang tải…</p> : null}
      {error ? <p className="impl-error">{error}</p> : null}
      {!loading && !error && rows.length === 0 ? <p className="impl-empty">Chưa có dữ liệu tháng này</p> : null}
      {rows.length ? (
        <div className="impl-table-wrap" style={{ marginTop: 12 }}>
          <table className="impl-table">
            <thead>
              <tr>
                <th>Nhân viên</th>
                <th className="impl-num">Việc</th>
                <th className="impl-num">Xong</th>
                <th className="impl-num">Nộp đúng hạn</th>
                <th className="impl-num">Pass lần 1</th>
                <th className="impl-num">NT đúng hạn</th>
                <th className="impl-num">Sửa</th>
                <th className="impl-num">KH h</th>
                <th className="impl-num">TT h</th>
                <th className="impl-num">TT/KH</th>
                <th className="impl-num">SLA duyệt</th>
                <th className="impl-num">Duyệt quá hạn</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.staff_id}>
                  <td>
                    <Link href={`/crm/staff/${row.staff_id}`} className="impl-person">
                      <span className="impl-avatar">{implInitials(row.staff_name)}</span>
                      <span className="impl-person__name">{row.staff_name}</span>
                    </Link>
                  </td>
                  <td className="impl-num">{row.task_count}</td>
                  <td className="impl-num">{row.completed_count}</td>
                  <td className="impl-num">
                    <span className={`impl-pill impl-pill--${implPctTone(row.on_time_submit_pct)}`}>{pctText(row.on_time_submit_pct)}</span>
                  </td>
                  <td className="impl-num">
                    <span className={`impl-pill impl-pill--${implPctTone(row.first_pass_pct)}`}>{pctText(row.first_pass_pct)}</span>
                  </td>
                  <td className="impl-num">
                    <span className={`impl-pill impl-pill--${implPctTone(row.accepted_on_time_pct)}`}>{pctText(row.accepted_on_time_pct)}</span>
                  </td>
                  <td className="impl-num">{row.revision_count}</td>
                  <td className="impl-num">{implHours(row.planned_hours)}</td>
                  <td className="impl-num">{implHours(row.actual_hours)}</td>
                  <td className="impl-num">{pctText(row.actual_planned_ratio)}</td>
                  <td className="impl-num">
                    <span className={`impl-pill impl-pill--${implPctTone(row.review_sla_pct)}`}>{pctText(row.review_sla_pct)}</span>
                  </td>
                  <td className="impl-num">{row.pending_overdue_reviews}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
