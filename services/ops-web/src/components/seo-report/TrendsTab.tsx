'use client';

import { useEffect, useState } from 'react';
import { seoFetch } from '@/lib/seo-agent-api';

interface TrendsScreen {
  reason: string | null;
  snapshot: null | {
    keywords: string[];
    compare_period_label: string;
    region: string;
    source: string;
    manual_label: string | null;
    fetched_at: string;
    series: unknown;
  };
  manualInputs: Array<{ id: string; approval_status: string; entered_by: string; entered_at: string }>;
}

export function TrendsTab({ token, customerId, period, canWrite, canApprove }: {
  token: string; customerId: string; period: string; canWrite: boolean; canApprove: boolean;
}) {
  const [data, setData] = useState<TrendsScreen | null>(null);
  const [csv, setCsv] = useState('');
  const [compare, setCompare] = useState('');
  const [error, setError] = useState('');

  async function reload() {
    const params = new URLSearchParams({ customer_id: customerId, period });
    const out = await seoFetch<{ data: TrendsScreen }>(token, `/api/v1/seo-agent/reports/trends?${params}`);
    setData(out.data);
  }

  useEffect(() => {
    if (!customerId || !period) return;
    void reload().catch((err: unknown) => setError(err instanceof Error ? err.message : 'Không tải Trends'));
  }, [token, customerId, period]);

  return (
    <div className="stack-gap">
      {data?.reason && <p>Chưa có dữ liệu. Lý do: {data.reason}.</p>}
      {data?.snapshot && (
        <div>
          <p>Kỳ so sánh: {data.snapshot.compare_period_label}</p>
          <p>Khu vực: {data.snapshot.region} · Nguồn: {data.snapshot.source}{data.snapshot.manual_label ? ` · ${data.snapshot.manual_label}` : ''}</p>
          <p>Từ khoá: {(data.snapshot.keywords || []).join(', ')}</p>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(data.snapshot.series, null, 2)}</pre>
        </div>
      )}
      {canWrite && (
        <div className="stack-gap">
          <input value={compare} onChange={(event) => setCompare(event.target.value)} placeholder="Kỳ so sánh bắt buộc" />
          <textarea value={csv} onChange={(event) => setCsv(event.target.value)} placeholder="CSV Trends" />
          <button type="button" onClick={() => void seoFetch(token, '/api/v1/seo-agent/reports/trends/csv', { method: 'POST', body: JSON.stringify({ customer_id: customerId, period, csv, compare_period_label: compare }) }).then(() => reload()).catch((err: unknown) => setError(err instanceof Error ? err.message : 'CSV lỗi'))}>Lưu CSV chờ duyệt</button>
        </div>
      )}
      <ul>
        {(data?.manualInputs ?? []).map((row) => (
          <li key={row.id}>{row.approval_status} · {row.entered_by} · {row.entered_at} · nhập tay
            {canApprove && row.approval_status === 'pending' && (
              <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/trends/csv/${row.id}/approve`, { method: 'POST', body: '{}' }).then(() => reload())}>Duyệt</button>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
