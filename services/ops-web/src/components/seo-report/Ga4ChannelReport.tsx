'use client';

import { useEffect, useState } from 'react';
import { fetchGa4Report, type Ga4Report } from '@/lib/seo-agent-api';

function show(value: number | null | undefined, reason: string): string {
  if (value == null) return reason;
  return String(value);
}

function rate(value: number | null | undefined, reason: string): string {
  if (value == null) return reason;
  return `${Math.round(value * 1000) / 10}%`;
}

export function Ga4ChannelReport({ token, customerId }: { token: string; customerId: string }) {
  const [period, setPeriod] = useState(() => new Date().toLocaleString('en-CA', { timeZone: 'Asia/Saigon' }).slice(0, 7));
  const [data, setData] = useState<Ga4Report | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token || !customerId || !period) return;
    let cancelled = false;
    setError('');
    fetchGa4Report(token, { customerId, period })
      .then((out) => { if (!cancelled) setData(out.data); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được GA4.'); });
    return () => { cancelled = true; };
  }, [token, customerId, period]);

  const reason = data?.reason || 'Chưa có dữ liệu. Lý do: GA4 chưa đồng bộ.';
  return (
    <div className="page-card stack-gap" data-sa="ga4-channel-report">
      <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>GA4 theo kênh</h2>
      <p className="muted">Số liệu đọc từ CRM. Không gọi Google khi mở trang.</p>
      <label>
        Kỳ
        <input className="fi" value={period} onChange={(event) => setPeriod(event.target.value)} aria-label="Kỳ GA4" />
      </label>
      {error ? <p>{error}</p> : null}
      {!data ? <p className="muted">Đang tải GA4…</p> : (
        <>
          {!data.synced ? <p>{reason}</p> : null}
          <ul>
            <li>Phiên property: {show(data.propertyTotals?.sessions, reason)}</li>
            <li>Phiên tương tác property: {show(data.propertyTotals?.engagedSessions, reason)}</li>
            <li>Tỷ lệ tương tác property: {rate(data.propertyTotals?.engagementRate, reason)}</li>
            <li>Sự kiện property: {show(data.propertyTotals?.eventCount, reason)}</li>
            <li>Key event property: {show(data.propertyTotals?.keyEvents, reason)}</li>
            <li>Phiên tổng kênh: {show(data.channelTotals?.sessions, reason)}</li>
            <li>Phiên tương tác tổng kênh: {show(data.channelTotals?.engagedSessions, reason)}</li>
            <li>Key event tổng kênh: {show(data.channelTotals?.keyEvents, reason)}</li>
            <li>So với kỳ trước: {data.sessionsChangeLabel || 'Không gắn nhãn tăng trưởng'}</li>
          </ul>
          {data.reconcileNote ? <p>{data.reconcileNote}</p> : null}
          {data.channels.length ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Kênh</th>
                  <th>Phiên</th>
                  <th>Phiên tương tác</th>
                  <th>Tỷ lệ tương tác</th>
                  <th>Sự kiện</th>
                  <th>Key event</th>
                </tr>
              </thead>
              <tbody>
                {data.channels.map((row) => (
                  <tr key={row.channel}>
                    <td>{row.channel}</td>
                    <td>{row.sessions}</td>
                    <td>{row.engagedSessions}</td>
                    <td>{rate(row.engagementRate, reason)}</td>
                    <td>{row.eventCount}</td>
                    <td>{row.keyEvents}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </>
      )}
    </div>
  );
}
