'use client';

import { useEffect, useState } from 'react';
import { seoFetch } from '@/lib/seo-agent-api';

interface MapRow {
  id: string;
  keyword: string;
  target_url: string | null;
  suggested_url: string | null;
  suggestion_source: string;
  status: string;
  entered_by: string;
  entered_at: string;
  approved_by: string | null;
}

export function KeywordMappingTab({
  token,
  customerId,
  period,
  canWrite,
  canApprove,
}: {
  token: string;
  customerId: string;
  period: string;
  canWrite: boolean;
  canApprove: boolean;
}) {
  const [rows, setRows] = useState<MapRow[]>([]);
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function reload() {
    const params = new URLSearchParams({ customer_id: customerId, period });
    const out = await seoFetch<{ data: { rows: MapRow[]; reason: string | null } }>(token, `/api/v1/seo-agent/reports/keyword-mapping?${params}`);
    setRows(out.data.rows);
    setReason(out.data.reason);
  }

  useEffect(() => {
    if (!customerId || !period) return;
    void reload().catch((err: unknown) => setError(err instanceof Error ? err.message : 'Không tải mapping'));
  }, [token, customerId, period]);

  return (
    <div className="stack-gap">
      {canWrite && (
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" onClick={() => void seoFetch(token, '/api/v1/seo-agent/reports/keyword-mapping/suggest', { method: 'POST', body: JSON.stringify({ customer_id: customerId, period }) }).then(() => reload())}>Gợi ý URL</button>
          <button type="button" onClick={() => void seoFetch(token, '/api/v1/seo-agent/reports/keyword-mapping/copy-previous', { method: 'POST', body: JSON.stringify({ customer_id: customerId, period }) }).then(() => reload())}>Sao chép từ kỳ trước</button>
        </div>
      )}
      {reason && <p>Chưa có dữ liệu. Lý do: {reason}.</p>}
      {error && <p className="error">{error}</p>}
      <table className="data-table">
        <thead>
          <tr><th>Từ khoá</th><th>URL gợi ý</th><th>Nguồn gợi ý</th><th>URL đích</th><th>Trạng thái</th><th>Người nhập</th><th>Thời điểm</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>{row.keyword}</td>
              <td>{row.suggested_url || '—'}</td>
              <td>{row.suggestion_source}</td>
              <td>
                {canWrite ? <input defaultValue={row.target_url || row.suggested_url || ''} onBlur={(event) => {
                  const next = event.target.value.trim();
                  if (!next) return;
                  void seoFetch(token, `/api/v1/seo-agent/reports/keyword-mapping/${row.id}/confirm`, { method: 'POST', body: JSON.stringify({ target_url: next }) }).then(() => reload());
                }} /> : (row.target_url || '—')}
              </td>
              <td>{row.status}{row.approved_by ? ` · ${row.approved_by}` : ''}</td>
              <td>{row.entered_by}</td>
              <td>{row.entered_at}</td>
              <td>
                {canApprove && (
                  <>
                    <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/keyword-mapping/${row.id}/approve`, { method: 'POST', body: '{}' }).then(() => reload())}>Duyệt</button>
                    <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/keyword-mapping/${row.id}/reject`, { method: 'POST', body: '{}' }).then(() => reload())}>Từ chối</button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
