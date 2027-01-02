'use client';

import { useEffect, useState } from 'react';
import { fetchContentAuditReport, type ContentPeriodReport } from '@/lib/seo-agent-api';
import { ErrorCard, SkeletonRows } from '@/components/seo-agent/bits';
import { seoReportFullEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { AcceptanceChecklist } from '@/components/seo-report/AcceptanceChecklist';

function showCount(value: number | null | undefined): string {
  if (value == null) return 'Chưa có dữ liệu';
  return String(value);
}

export function ContentAuditTab({
  token,
  customerId,
  period,
  onPeriodChange,
  canWrite = false,
  canApprove = false,
}: {
  token: string;
  customerId: string;
  period: string;
  onPeriodChange: (period: string) => void;
  canWrite?: boolean;
  canApprove?: boolean;
}) {
  useSeoRuntimeFlags();
  const [pageType, setPageType] = useState('');
  const [data, setData] = useState<ContentPeriodReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!customerId || !period) return;
    let cancelled = false;
    setError('');
    fetchContentAuditReport(token, { customerId, period, pageType: pageType || undefined })
      .then((out) => { if (!cancelled) setData(out.data); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được audit nội dung.'); });
    return () => { cancelled = true; };
  }, [token, customerId, period, pageType]);

  if (!customerId) return <p className="muted">Chọn khách để xem audit nội dung theo kỳ.</p>;

  return (
    <div className="stack-gap">
      <div className="form-row" style={{ alignItems: 'end', gap: '1rem', flexWrap: 'wrap' }}>
        <label>
          Kỳ
          <input type="month" value={period} onChange={(e) => onPeriodChange(e.target.value)} />
        </label>
        <label>
          Loại trang
          <select value={pageType} onChange={(e) => setPageType(e.target.value)}>
            <option value="">Tất cả</option>
            <option value="home">Trang chủ</option>
            <option value="blog">Blog</option>
            <option value="page">Trang</option>
          </select>
        </label>
      </div>
      {error ? <ErrorCard message={error} /> : null}
      {!data && !error ? <SkeletonRows count={4} /> : null}
      {data && data.audit.length === 0 ? (
        <p>{data.auditReason ?? 'Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.'}</p>
      ) : null}
      {data && data.audit.length > 0 ? (
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>URL</th>
                <th>Loại</th>
                <th>H2</th>
                <th>Ảnh</th>
                <th>Ảnh thiếu alt</th>
                <th>Link nội bộ</th>
                <th>Link ra ngoài</th>
                <th>FAQ</th>
                <th>Title</th>
                <th>Meta</th>
                <th>Số từ</th>
                <th>Schema</th>
                <th>Điểm chất lượng</th>
              </tr>
            </thead>
            <tbody>
              {data.audit.map((row) => (
                <tr key={row.url}>
                  <td>{row.url}</td>
                  <td>{row.pageType ?? 'Chưa có dữ liệu'}</td>
                  <td>{showCount(row.h2Count)}</td>
                  <td>{showCount(row.imageCount)}</td>
                  <td>{showCount(row.imagesMissingAlt)}</td>
                  <td>{showCount(row.internalLinks)}</td>
                  <td>{showCount(row.externalLinks)}</td>
                  <td>{showCount(row.faqCount)}</td>
                  <td>{showCount(row.titleLength)}</td>
                  <td>{showCount(row.metaDescLength)}</td>
                  <td>{showCount(row.wordCount)}</td>
                  <td>{row.schemaTypes.length ? row.schemaTypes.join(', ') : 'Chưa có dữ liệu'}</td>
                  <td>{showCount(row.qualityScore)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="muted">Điểm chất lượng tính từ số liệu crawl. LLM không tạo số này.</p>
      {seoReportFullEnabled() ? (
        <AcceptanceChecklist token={token} customerId={customerId} period={period} canWrite={canWrite} canApprove={canApprove} />
      ) : null}
    </div>
  );
}
