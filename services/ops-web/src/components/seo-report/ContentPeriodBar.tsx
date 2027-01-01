'use client';

import { useEffect, useState } from 'react';
import { decideContentPlan, fetchContentPeriodReport, saveContentPlan, type ContentPeriodReport } from '@/lib/seo-agent-api';

function show(value: number | null, reason: string | null): string {
  if (value == null) return reason ?? 'Chưa có dữ liệu.';
  return String(value);
}

export function ContentPeriodBar({
  token,
  customerId,
  period,
  canWrite,
  canApprove,
  onPeriodChange,
}: {
  token: string;
  customerId: string;
  period: string;
  canWrite: boolean;
  canApprove: boolean;
  onPeriodChange: (period: string) => void;
}) {
  const [data, setData] = useState<ContentPeriodReport | null>(null);
  const [planned, setPlanned] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!customerId || !period) return;
    let cancelled = false;
    fetchContentPeriodReport(token, { customerId, period })
      .then((out) => {
        if (cancelled) return;
        setData(out.data);
        setPlanned(out.data.plan ? String(out.data.plan.plannedCount) : '');
      })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được kế hoạch nội dung.'); });
    return () => { cancelled = true; };
  }, [token, customerId, period]);

  if (!customerId) return <p className="muted">Chọn khách để xem kế hoạch số bài theo kỳ.</p>;

  return (
    <div className="page-card stack-gap">
      <h2 style={{ fontSize: '1rem' }}>Kế hoạch số bài</h2>
      <label>
        Kỳ
        <input type="month" value={period} onChange={(e) => onPeriodChange(e.target.value)} />
      </label>
      {error ? <p className="error">{error}</p> : null}
      <p>Kế hoạch đã duyệt: <strong>{show(data?.plannedCount ?? null, data?.plannedReason ?? null)}</strong></p>
      <p>Đã xuất bản: <strong>{show(data?.publishedCount ?? null, data?.publishedReason ?? null)}</strong></p>
      <p>Đã index: <strong>{show(data?.indexedCount ?? null, data?.indexedReason ?? null)}</strong></p>
      {data?.plan ? (
        <p className="muted">
          {data.manualLabel}: {data.plan.plannedCount} bài · nhập bởi {data.plan.enteredBy} lúc {data.plan.enteredAt}
          {' · '}sửa bởi {data.plan.updatedBy} lúc {data.plan.updatedAt}
          {' · '}{data.plan.approvalStatus}
          {data.plan.approvedBy ? ` · duyệt bởi ${data.plan.approvedBy} lúc ${data.plan.approvedAt}` : ''}
        </p>
      ) : null}
      {canWrite ? (
        <form
          className="form-row"
          onSubmit={(event) => {
            event.preventDefault();
            void saveContentPlan(token, { customer_id: customerId, period, planned_count: Number(planned) })
              .then((out) => setData(out.data))
              .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Không lưu được kế hoạch.'));
          }}
        >
          <label>
            Số bài kế hoạch
            <input value={planned} onChange={(e) => setPlanned(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-sm">Lưu kế hoạch</button>
        </form>
      ) : null}
      {canApprove ? (
        <p>
          <button type="button" className="btn btn-sm" onClick={() => void decideContentPlan(token, { customer_id: customerId, period }, 'approve').then((out) => setData(out.data))}>Duyệt</button>
          {' '}
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void decideContentPlan(token, { customer_id: customerId, period }, 'reject').then((out) => setData(out.data))}>Từ chối</button>
        </p>
      ) : null}
      {data?.articles.length ? (
        <ul>
          {data.articles.map((article) => (
            <li key={article.id}>{article.title}: {article.indexDisplay}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
