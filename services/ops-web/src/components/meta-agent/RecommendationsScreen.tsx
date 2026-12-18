'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button, Card, Chip, StatCard, Table } from '@rnosai/ui';
import { metaAgentApprovalsEnabled, metaAgentRecommendationsEnabled } from '@/lib/meta-agent/flags';
import {
  acceptanceRate,
  actionSummary,
  clientLabel,
  confidenceView,
  countByStatus,
  effectiveStatus,
  filterByStatus,
  formatDateTime,
  impactSummary,
  maskPii,
  NOT_SET,
  policyView,
  riskView,
  shortId,
  statusView,
  type StatusFilter,
} from '@/lib/meta-agent/recommendations';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { ScrollFrame } from './console-parts';
import { PendingNotice, ToneBadge, useRecommendationData } from './recommendation-parts';

const FILTERS: Array<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'chờ duyệt', label: 'Chờ duyệt' },
  { id: 'accepted_manual', label: 'Đã chấp nhận (làm tay)' },
  { id: 'từ chối', label: 'Từ chối' },
  { id: 'hoãn', label: 'Hoãn' },
  { id: 'hết hạn', label: 'Hết hạn' },
];

function Body() {
  const data = useRecommendationData();
  const [filter, setFilter] = useState<StatusFilter>('all');
  const now = new Date();

  if (!data.ready) return <p>Đang tải…</p>;
  if (!data.allowedView || data.failure?.kind === 'forbidden') {
    return (
      <p className="error" role="alert">
        Thiếu quyền xem đề xuất của Meta Ads Agent.
      </p>
    );
  }

  const counts = countByStatus(data.rows, now);
  const rate = acceptanceRate(data.kpi);
  const shown = filterByStatus(data.rows, filter, now);
  const decidedManual = counts.accepted_manual ?? 0;
  const closedOther = (counts['từ chối'] ?? 0) + (counts.hoãn ?? 0);

  return (
    <>
      <PendingNotice />
      {data.failure?.kind === 'flag_off' ? (
        <div className="maa-callout maa-callout--info" role="status" data-testid="maa-feature-off">
          <b>Tính năng đang tắt</b>
          <span>Máy chủ chưa bật ghi đề xuất cho tenant này.</span>
        </div>
      ) : null}
      {data.failure && data.failure.kind !== 'flag_off' ? (
        <div className="maa-callout maa-callout--danger" role="alert">
          <b>Không tải được đề xuất</b>
          <span>{data.failure.text}</span>
          <div className="maa-row">
            <Button variant="secondary" size="sm" onClick={() => void data.reload()}>
              Thử lại
            </Button>
          </div>
        </div>
      ) : null}
      {!data.failure ? (
        <>
          <div className="maa-grid maa-grid--4 maa-summary-grid">
            <StatCard accent="sky" value={counts['chờ duyệt'] ?? 0} label="Đề xuất chờ duyệt" />
            <StatCard accent="won" value={decidedManual} label="Đã chấp nhận (làm tay)" />
            <StatCard accent="warm" value={closedOther} label="Từ chối hoặc hoãn" />
            <StatCard
              accent="iris"
              value={rate.pct === null ? NOT_SET : `${rate.pct}%`}
              label={rate.pct === null ? 'Tỷ lệ chấp nhận' : `Tỷ lệ chấp nhận (${rate.decided} phản hồi)`}
            />
          </div>
          <Card>
            <div className="maa-row">
              <h3 style={{ margin: 0 }}>Hàng đề xuất</h3>
              <span className="maa-sp" />
              {FILTERS.map((item) => (
                <Chip key={item.id} active={filter === item.id} onClick={() => setFilter(item.id)}>
                  {item.label}
                  {item.id === 'all' ? ` (${data.rows.length})` : ` (${counts[item.id] ?? 0})`}
                </Chip>
              ))}
            </div>
            {data.loading ? <p>Đang tải…</p> : null}
            {!data.loading && data.rows.length === 0 ? (
              <p data-testid="maa-empty">
                Chưa có đề xuất nào. Đề xuất xuất hiện khi agent chạy và ghi đề xuất cho khách của tenant này.
              </p>
            ) : null}
            {!data.loading && data.rows.length > 0 && shown.length === 0 ? <p>Không có đề xuất ở trạng thái này.</p> : null}
            {shown.length > 0 ? (
              <div style={{ marginTop: '12px' }}><ScrollFrame>
                <Table className="data-table maa-rec-table" aria-label="Đề xuất của agent">
                  <thead>
                    <tr>
                      <th>Mã</th>
                      <th>Khách / Ad account</th>
                      <th>Đối tượng</th>
                      <th>Hành động và lý do</th>
                      <th>Mức rủi ro</th>
                      <th>Độ tin cậy</th>
                      <th>Policy (mô phỏng)</th>
                      <th>Hiệu quả kỳ vọng</th>
                      <th>Hết hạn</th>
                      <th>Trạng thái</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((row) => {
                      const status = effectiveStatus(row, now);
                      return (
                        <tr key={row.id}>
                          <td className="mono">{shortId(row.id)}</td>
                          <td>
                            <span className="mono">{clientLabel(row)}</span>
                            <div className="maa-sm muted mono">{row.ad_account_id || NOT_SET}</div>
                          </td>
                          <td>
                            {row.type || NOT_SET}
                            <div className="maa-sm muted mono">{row.object_id || NOT_SET}</div>
                          </td>
                          <td>
                            <b>{actionSummary(row.action)}</b>
                            <div className="maa-sm muted">{maskPii(row.reason) || NOT_SET}</div>
                            <div className="maa-sm muted">
                              {row.playbook_code || NOT_SET}
                              {row.weak_label ? (
                                <>
                                  {' '}
                                  <span className="maa-weak">{row.weak_label}</span>
                                </>
                              ) : null}
                            </div>
                          </td>
                          <td>
                            <ToneBadge view={riskView(row.risk_level)} />
                          </td>
                          <td>
                            <ToneBadge view={confidenceView(row.confidence)} />
                          </td>
                          <td>
                            <ToneBadge view={policyView(row.policy)} />
                            {row.policy?.explanation ? (
                              <div className="maa-sm muted">{maskPii(row.policy.explanation)}</div>
                            ) : null}
                          </td>
                          <td>{impactSummary(row.expected_impact)}</td>
                          <td>{formatDateTime(row.expires_at)}</td>
                          <td>
                            <ToneBadge view={statusView(status)} />
                          </td>
                          <td>
                            {status === 'chờ duyệt' && metaAgentApprovalsEnabled() ? (
                              <Link className="rn-btn rn-btn--secondary rn-btn--sm" href="/meta/agent/approvals">
                                Mở hàng duyệt
                              </Link>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </ScrollFrame></div>
            ) : null}
            <p className="maa-sm muted" style={{ marginTop: '10px' }}>
              Mức rủi ro hoặc số liệu chưa có nguồn hiển thị là “{NOT_SET}”. Kết quả trước/sau chỉ là chỉ báo yếu.
              Agent chỉ đề xuất: mọi hành động đều chờ người duyệt.
            </p>
          </Card>
        </>
      ) : null}
    </>
  );
}

export function RecommendationsScreen() {
  return (
    <MetaAgentPageShell
      title="Đề xuất & hành động"
      subtitle="Đề xuất của agent, chưa thực thi trên Meta"
      featureEnabled={metaAgentRecommendationsEnabled()}
      featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED"
    >
      <Body />
    </MetaAgentPageShell>
  );
}
