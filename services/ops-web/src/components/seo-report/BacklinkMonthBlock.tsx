'use client';

import { useEffect, useState } from 'react';
import { decideBacklinkCsv, fetchBacklinkReport, importBacklinkCsv, type BacklinkScreen } from '@/lib/seo-agent-api';

function cell(value: number | null): string {
  return value == null ? 'Chưa có dữ liệu' : String(value);
}

export function BacklinkMonthBlock({
  token,
  customerId,
  period,
  canWrite,
  canApprove,
  title,
}: {
  token: string;
  customerId: string;
  period: string;
  canWrite: boolean;
  canApprove: boolean;
  title: string;
}) {
  const [data, setData] = useState<BacklinkScreen | null>(null);
  const [error, setError] = useState('');
  const [csv, setCsv] = useState('');
  const [kind, setKind] = useState('competitor_backlinks_csv');

  async function reload() {
    const out = await fetchBacklinkReport(token, { customerId, period });
    setData(out.data);
  }

  useEffect(() => {
    if (!customerId || !period) return;
    let cancelled = false;
    fetchBacklinkReport(token, { customerId, period })
      .then((out) => { if (!cancelled) setData(out.data); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được backlink.'); });
    return () => { cancelled = true; };
  }, [token, customerId, period]);

  return (
    <div className="stack-gap">
      <h3>{title}</h3>
      {data?.reason && <p>Chưa có dữ liệu. Lý do: {data.reason}.</p>}
      {error && <p className="error">{error}</p>}
      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Domain</th>
              <th>Vai trò</th>
              <th>Backlink</th>
              <th>Referring domains</th>
              <th>Dofollow</th>
              <th>Chỉ số</th>
              <th>Nguồn</th>
            </tr>
          </thead>
          <tbody>
            {(data?.rows ?? []).map((row) => (
              <tr key={`${row.domain}-${row.source}`}>
                <td>{row.domain}</td>
                <td>{row.role}</td>
                <td>{cell(row.backlinks)}</td>
                <td>{cell(row.referring_domains)}</td>
                <td>{row.dofollow_ratio == null ? 'Chưa có dữ liệu' : String(row.dofollow_ratio)}</td>
                <td>{row.domain_rank == null ? 'Chưa có dữ liệu' : `${row.rank_label}: ${row.domain_rank}`}</td>
                <td>{row.source}{row.source !== 'dataforseo' ? ' · nhập tay' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canWrite && (
        <div className="stack-gap">
          <select value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="competitor_backlinks_csv">CSV đối thủ</option>
            <option value="ahrefs_backlinks_csv">CSV Ahrefs</option>
          </select>
          <textarea value={csv} onChange={(event) => setCsv(event.target.value)} placeholder="domain,backlinks,referring_domains,dofollow_ratio,domain_rank" />
          <button type="button" onClick={() => void importBacklinkCsv(token, { customer_id: customerId, period, input_type: kind, csv }).then(() => reload()).catch((err: unknown) => setError(err instanceof Error ? err.message : 'CSV lỗi'))}>Lưu CSV chờ duyệt</button>
        </div>
      )}
      <ul>
        {(data?.manualInputs ?? []).map((row) => (
          <li key={row.id}>
            {row.input_type} · {row.approval_status} · {row.entered_by} · {row.entered_at} · nhập tay
            {canApprove && row.approval_status === 'pending' && (
              <>
                <button type="button" onClick={() => void decideBacklinkCsv(token, row.id, 'approve').then(() => reload())}>Duyệt</button>
                <button type="button" onClick={() => void decideBacklinkCsv(token, row.id, 'reject').then(() => reload())}>Từ chối</button>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
