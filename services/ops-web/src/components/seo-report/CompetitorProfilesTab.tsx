'use client';

import { useEffect, useState } from 'react';
import {
  decideCompetitorProfile,
  fetchCompetitorProfiles,
  importCompetitorProfiles,
  updateCompetitorProfile,
  type CompetitorScreen,
} from '@/lib/seo-agent-api';
import { BacklinkMonthBlock } from '@/components/seo-report/BacklinkMonthBlock';
import { fetchCompetitorMetrics, type CompetitorMetricsScreen } from '@/lib/seo-agent-api';

const GROUPS = ['trực tiếp', 'gián tiếp', 'thị trường', 'tìm kiếm'];

export function CompetitorProfilesTab({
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
  const [data, setData] = useState<CompetitorScreen | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [metrics, setMetrics] = useState<CompetitorMetricsScreen | null>(null);

  async function reload() {
    const out = await fetchCompetitorProfiles(token, { customerId, period });
    setData(out.data);
  }

  useEffect(() => {
    if (!customerId || !period) return;
    let cancelled = false;
    setError('');
    fetchCompetitorProfiles(token, { customerId, period })
      .then((out) => { if (!cancelled) setData(out.data); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được hồ sơ đối thủ.'); });
    fetchCompetitorMetrics(token, { customerId, period })
      .then((out) => { if (!cancelled) setMetrics(out.data); })
      .catch(() => { if (!cancelled) setMetrics(null); });
    return () => { cancelled = true; };
  }, [token, customerId, period]);

  return (
    <div className="stack-gap">
      <p className="muted">Hồ sơ đối thủ. Chỉ hồ sơ đã duyệt được dùng để so sánh. Kỳ {period}.</p>
      {canWrite && (
        <button type="button" disabled={busy} onClick={() => void (async () => {
          setBusy(true);
          setError('');
          try {
            await importCompetitorProfiles(token, customerId);
            await reload();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Không lấy được cấu hình site.');
          } finally {
            setBusy(false);
          }
        })()}>Lấy từ cấu hình site</button>
      )}
      {error && <p className="error">{error}</p>}
      {data?.reason && <p>Chưa có dữ liệu. Lý do: {data.reason}.</p>}
      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Domain</th>
              <th>Tên</th>
              <th>Nhóm</th>
              <th>Lý do chọn</th>
              <th>Ghi chú</th>
              <th>Duyệt</th>
              <th>Người nhập</th>
              <th>Thời điểm</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(data?.rows ?? []).map((row) => (
              <tr key={row.id}>
                <td>{row.domain}</td>
                <td>{row.name}</td>
                <td>
                  {canWrite ? (
                    <select defaultValue={row.competitor_group} onChange={(event) => void updateCompetitorProfile(token, row.id, { competitor_group: event.target.value }).then(() => reload())}>
                      {GROUPS.map((group) => <option key={group} value={group}>{group}</option>)}
                    </select>
                  ) : row.competitor_group}
                </td>
                <td>{row.selection_reason || '—'}</td>
                <td>
                  {canWrite ? (
                    <input defaultValue={row.notes} onBlur={(event) => {
                      if (event.target.value === row.notes) return;
                      void updateCompetitorProfile(token, row.id, { notes: event.target.value }).then(() => reload());
                    }} />
                  ) : (row.notes || '—')}
                </td>
                <td>{row.approval_status}{row.approved_by ? ` · ${row.approved_by}` : ''}</td>
                <td>{row.entered_by}</td>
                <td>{row.entered_at}</td>
                <td>
                  {canApprove && row.approval_status !== 'approved' && (
                    <button type="button" onClick={() => void decideCompetitorProfile(token, row.id, 'approve').then(() => reload())}>Duyệt</button>
                  )}
                  {canApprove && row.approval_status !== 'rejected' && (
                    <button type="button" onClick={() => void decideCompetitorProfile(token, row.id, 'reject').then(() => reload())}>Từ chối</button>
                  )}
                </td>
              </tr>
            ))}
            {!data?.rows.length && (
              <tr><td colSpan={9} className="muted">Chưa có dữ liệu. Lý do: chưa nhập hồ sơ đối thủ.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <BacklinkMonthBlock token={token} customerId={customerId} period={period} canWrite={canWrite} canApprove={canApprove} title="So sánh backlink" />
      <h3>Keyword gap</h3>
      {metrics?.gapReason && <p>Chưa có dữ liệu. Lý do: {metrics.gapReason}.</p>}
      <ul>{(metrics?.gaps ?? []).map((row) => <li key={`${row.keyword}-${row.competitor_domain}`}>{row.keyword} · {row.competitor_domain} vị trí {row.competitor_position} · {row.rank_check_date}</li>)}</ul>
      <h3>{metrics?.trafficLabel || 'Lưu lượng ước tính (DataForSEO Labs)'}</h3>
      {metrics?.trafficReason && <p>Chưa có dữ liệu. Lý do: {metrics.trafficReason}.</p>}
      <ul>{(metrics?.traffic ?? []).map((row) => <li key={row.domain}>{row.domain}: {row.estimated_traffic == null ? 'Chưa có dữ liệu' : row.estimated_traffic} · {row.label}</li>)}</ul>
    </div>
  );
}
