'use client';

import { useEffect, useState } from 'react';
import { createManualInput, fetchIndexingReport, type IndexingReport } from '@/lib/seo-agent-api';
import { EmptyState, ErrorCard, SkeletonRows } from '@/components/seo-agent/bits';

function show(value: number | null, reason: string): string {
  if (value == null) return `Chưa có dữ liệu. Lý do: ${reason}.`;
  return String(value);
}

export function IndexingTab({
  token,
  customerId,
  period,
  canWrite,
  onPeriodChange,
}: {
  token: string;
  customerId: string;
  period: string;
  canWrite: boolean;
  onPeriodChange: (period: string) => void;
}) {
  const [data, setData] = useState<IndexingReport | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [knownUrls, setKnownUrls] = useState('');
  const [fileName, setFileName] = useState('');
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState('');

  useEffect(() => {
    if (!customerId || !period) return;
    let cancelled = false;
    setError('');
    fetchIndexingReport(token, { customerId, period, status: status || undefined })
      .then((out) => { if (!cancelled) setData(out.data); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được lập chỉ mục.'); });
    return () => { cancelled = true; };
  }, [token, customerId, period, status]);

  if (!customerId) return <EmptyState>Chọn khách hàng để xem lập chỉ mục.</EmptyState>;
  if (error) return <ErrorCard message={error} />;
  if (!data) return <SkeletonRows count={3} />;

  const reason = data.sourceReason || 'chưa đồng bộ';
  return (
    <div className="stack-gap" data-sa="indexing-tab">
      <p className="muted">Số liệu đọc từ CRM. Không gọi Google khi mở tab.</p>
      <label>
        Kỳ
        <input className="fi" value={period} onChange={(event) => onPeriodChange(event.target.value)} aria-label="Kỳ báo cáo" />
      </label>
      <label>
        Trạng thái
        <select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">Tất cả</option>
          <option value="indexed">Đã index</option>
          <option value="not_indexed">Chưa index</option>
        </select>
      </label>
      <ul>
        <li>URL sitemap (Sitemaps API): {data.sitemapUrlCount == null ? (data.sitemapUrlReason || 'Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.') : data.sitemapUrlCount}</li>
        <li>URL đã gửi (Sitemaps API): {data.submittedUrlCount == null ? (data.sitemapUrlReason || 'Chưa có dữ liệu. Lý do: chưa đồng bộ Sitemaps.') : data.submittedUrlCount}</li>
        <li>URL sitemap XML: {show(data.sitemapXmlUrlCount, 'chưa tải sitemap XML')}</li>
        <li>{data.inspectionProgress || show(data.inspectedUrlCount, reason)}</li>
        <li>Tỷ lệ URL đã kiểm: {data.inspectionRatio == null ? show(null, reason) : `${Math.round(data.inspectionRatio * 1000) / 10}%`}</li>
        <li>URL đã index: {show(data.indexedUrlCount, reason)}</li>
        <li>Tỷ lệ index: {data.indexRate == null ? show(null, reason) : `${Math.round(data.indexRate * 1000) / 10}%`}</li>
        <li>Tỷ lệ index báo cáo: {data.reportIndexRateDisplay || show(null, reason)}</li>
        <li>Tất cả URL đã biết: {data.knownUrlCount == null ? (data.knownUrlReason || show(null, 'chưa nhập')) : data.knownUrlCount}</li>
        <li>Trạng thái nguồn: {data.sourceStatus}{data.sourceReason ? ` · ${data.sourceReason}` : ''}</li>
      </ul>
      <h2>Lý do chưa index</h2>
      {Object.keys(data.notIndexedByReason).length === 0 ? <p>{show(null, reason)}</p> : (
        <ul>
          {Object.entries(data.notIndexedByReason).map(([coverage, count]) => (
            <li key={coverage}>{coverage}: {count}</li>
          ))}
        </ul>
      )}
      <h2>Diễn biến theo ngày kiểm</h2>
      {data.daily.length === 0 ? <p>{show(null, reason)}</p> : (
        <ul>
          {data.daily.map((row) => <li key={row.day}>{row.day}: đã kiểm {row.inspected}, đã index {row.indexed}</li>)}
        </ul>
      )}
      <h2>Đối chiếu sitemap</h2>
      <ul>
        {data.sitemapCompare.map((row) => (
          <li key={row.source}>{row.source}: {show(row.urlCount, reason)}{row.asOf ? ` · ${row.asOf}` : ''}</li>
        ))}
      </ul>
      <h2>Nhập file Page indexing</h2>
      <p className="muted">Lưu vào dữ liệu nhập tay. Chỉ dòng đã được CEO/MKL duyệt mới vào báo cáo. Nhãn nhập tay.</p>
      {canWrite ? (
        <form
          className="stack-gap"
          onSubmit={(event) => {
            event.preventDefault();
            const count = Number(knownUrls);
            if (!Number.isFinite(count)) {
              setSaved('Nhập số URL đã biết.');
              return;
            }
            void createManualInput(token, {
              customer_id: customerId,
              period,
              input_type: 'gsc_page_indexing',
              value_json: { known_urls: count },
              file_name: fileName || null,
              note,
            }).then(() => setSaved('Đã lưu, chờ CEO/MKL duyệt.')).catch((err: unknown) => {
              setSaved(err instanceof Error ? err.message : 'Không lưu được file Page indexing.');
            });
          }}
        >
          <label>
            Tất cả URL đã biết
            <input className="fi" value={knownUrls} onChange={(event) => setKnownUrls(event.target.value)} />
          </label>
          <label>
            Tên file
            <input className="fi" value={fileName} onChange={(event) => setFileName(event.target.value)} />
          </label>
          <label>
            Ghi chú
            <input className="fi" value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          <button type="submit" className="btn btn-sm">Lưu nhập tay</button>
        </form>
      ) : <p className="muted">Chỉ Team SEO được nhập file.</p>}
      {saved ? <p className="badge">{saved}</p> : null}
    </div>
  );
}
