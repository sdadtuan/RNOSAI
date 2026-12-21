'use client';

import { useState } from 'react';
import { Button, Card, Input, Tabs, Table } from '@rnosai/ui';
import { metaAgentApprovalsEnabled, metaAgentGd3Enabled } from '@/lib/meta-agent/flags';
import {
  actionSummary,
  canAcceptRow,
  canDecideRow,
  clientLabel,
  confidenceView,
  countByStatus,
  effectiveStatus,
  feedbackErrorText,
  formatDateTime,
  maskPii,
  NOT_SET,
  policyView,
  riskView,
  sendFeedback,
  shortId,
  statusView,
  type Decision,
  type RecommendationRow,
} from '@/lib/meta-agent/recommendations';
import { getAccessToken } from '@/lib/auth';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { ScrollFrame } from './console-parts';
import { CrQueue } from './Gd3Screens';
import { PendingNotice, ToneBadge, useRecommendationData } from './recommendation-parts';

type TabId = 'rec' | 'ca' | 'cr';

function Body() {
  const data = useRecommendationData();
  const [tab, setTab] = useState<TabId>('rec');
  const [busy, setBusy] = useState('');
  const [rejecting, setRejecting] = useState('');
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState('');
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [done, setDone] = useState('');
  const now = new Date();

  if (!data.ready) return <p>Đang tải…</p>;
  if (!data.allowedView || data.failure?.kind === 'forbidden') {
    return (
      <p className="error" role="alert">
        Thiếu quyền xem hàng duyệt của Meta Ads Agent.
      </p>
    );
  }

  const counts = countByStatus(data.rows, now);
  const pending = data.rows.filter((row) => effectiveStatus(row, now) === 'chờ duyệt');
  const recent = data.rows.filter((row) => effectiveStatus(row, now) !== 'chờ duyệt');

  async function decide(row: RecommendationRow, decision: Decision, reasonCode?: string) {
    const token = getAccessToken();
    if (!token || !data.user) {
      setRowError((prev) => ({ ...prev, [row.id]: 'Chưa đăng nhập. Đăng nhập lại.' }));
      return;
    }
    setBusy(row.id);
    setDone('');
    try {
      await sendFeedback(token, row.id, { decision, reason_code: reasonCode });
      setRowError((prev) => ({ ...prev, [row.id]: '' }));
      setRejecting('');
      setReason('');
      setDone(
        decision === 'accept'
          ? 'Đã ghi chấp nhận. Người phụ trách tự làm trên Ads Manager; hệ thống không thay đổi gì trên Meta.'
          : decision === 'reject'
            ? 'Đã ghi từ chối.'
            : 'Đã ghi hoãn.',
      );
      await data.reload();
    } catch (error) {
      if (decision === 'reject' && feedbackErrorText(error) === 'Cần nhập lý do từ chối.') {
        setReasonError('Cần nhập lý do từ chối.');
      } else {
        setRowError((prev) => ({ ...prev, [row.id]: feedbackErrorText(error) }));
      }
    } finally {
      setBusy('');
    }
  }

  function submitReject(row: RecommendationRow) {
    if (!reason.trim()) {
      setReasonError('Cần nhập lý do từ chối.');
      return;
    }
    setReasonError('');
    void decide(row, 'reject', reason.trim());
  }

  return (
    <>
      <PendingNotice context={metaAgentGd3Enabled() ? 'approvals-gd3' : undefined} />
      <Tabs
        className="maa-tabs"
        value={tab}
        onChange={(id) => setTab(id as TabId)}
        items={[
          { id: 'rec', label: `Đề xuất chờ duyệt (${counts['chờ duyệt'] ?? 0})` },
          { id: 'ca', label: 'CA1/CA2/CA3' },
          { id: 'cr', label: 'CR ads R3/R4' },
        ]}
      />
      {tab === 'ca' ? (
        <Card data-testid="maa-ca-empty">
          <h3>Duyệt nội dung CA1/CA2/CA3</h3>
          <p>Chưa có mục nào. Hàng duyệt nội dung có từ GĐC1.</p>
        </Card>
      ) : null}
      {tab === 'cr' && metaAgentGd3Enabled() ? <CrQueue /> : null}
      {tab === 'cr' && !metaAgentGd3Enabled() ? (
        <Card data-testid="maa-cr-empty">
          <h3>Duyệt CR ads R3/R4</h3>
          <p>Chưa có CR nào. Hàng duyệt CR ads có từ GĐ3.</p>
        </Card>
      ) : null}
      {tab === 'rec' ? (
        <>
          {data.failure?.kind === 'flag_off' ? (
            <div className="maa-callout maa-callout--info" role="status" data-testid="maa-feature-off">
              <b>Tính năng đang tắt</b>
              <span>Máy chủ chưa bật ghi đề xuất cho tenant này.</span>
            </div>
          ) : null}
          {data.failure && data.failure.kind !== 'flag_off' ? (
            <div className="maa-callout maa-callout--danger" role="alert">
              <b>Không tải được hàng duyệt</b>
              <span>{data.failure.text}</span>
              <div className="maa-row">
                <Button variant="secondary" size="sm" onClick={() => void data.reload()}>
                  Thử lại
                </Button>
              </div>
            </div>
          ) : null}
          {done ? (
            <div className="maa-callout maa-callout--ok" role="status" data-testid="maa-done">
              <span>{done}</span>
            </div>
          ) : null}
          {!data.failure ? (
            <>
              <Card>
                <h3>Hàng duyệt</h3>
                {!data.allowedDecide ? (
                  <p className="maa-sm muted" data-testid="maa-view-only">
                    Bạn chỉ có quyền xem. Cần quyền <span className="maa-param">meta_agent_rec:decide</span> để quyết định.
                  </p>
                ) : null}
                {data.loading ? <p>Đang tải…</p> : null}
                {!data.loading && pending.length === 0 ? (
                  <p data-testid="maa-empty">Không có đề xuất nào chờ duyệt.</p>
                ) : null}
                {pending.length > 0 ? (
                  <ScrollFrame>
                    <Table className="data-table maa-approval-table" aria-label="Đề xuất chờ duyệt">
                      <thead>
                        <tr>
                          <th>Mục</th>
                          <th>Khách / Ad account</th>
                          <th>Mức rủi ro</th>
                          <th>Độ tin cậy</th>
                          <th>Policy (mô phỏng)</th>
                          <th>Hết hạn</th>
                          <th>Trạng thái</th>
                          <th>Quyết định</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pending.map((row) => {
                          const canAct = canDecideRow(row, now);
                          const canAccept = canAcceptRow(row, now);
                          const open = rejecting === row.id;
                          return (
                            <tr key={row.id}>
                              <td>
                                <b>{actionSummary(row.action)}</b>
                                <div className="maa-sm muted">
                                  {row.type || NOT_SET} · <span className="mono">{row.object_id || NOT_SET}</span>
                                </div>
                                <div className="maa-sm muted">{maskPii(row.reason) || NOT_SET}</div>
                              </td>
                              <td>
                                <span className="mono">{clientLabel(row)}</span>
                                <div className="maa-sm muted mono">{row.ad_account_id || NOT_SET}</div>
                              </td>
                              <td>
                                <ToneBadge view={riskView(row.risk_level)} />
                              </td>
                              <td>
                                <ToneBadge view={confidenceView(row.confidence)} />
                              </td>
                              <td>
                                <ToneBadge view={policyView(row.policy)} />
                              </td>
                              <td>{formatDateTime(row.expires_at)}</td>
                              <td>
                                <ToneBadge view={statusView('chờ duyệt')} />
                              </td>
                              <td>
                                {canAct ? (
                                  <div className="maa-actions">
                                    <div className="maa-row">
                                      {canAccept ? (
                                        <>
                                          <Button
                                            variant="primary"
                                            size="sm"
                                            disabled={busy === row.id}
                                            onClick={() => void decide(row, 'accept')}
                                          >
                                            Chấp nhận (làm tay)
                                          </Button>
                                          <Button
                                            variant="secondary"
                                            size="sm"
                                            disabled={busy === row.id}
                                            onClick={() => void decide(row, 'postpone')}
                                          >
                                            Hoãn
                                          </Button>
                                        </>
                                      ) : null}
                                      <Button
                                        variant="danger"
                                        size="sm"
                                        disabled={busy === row.id}
                                        onClick={() => {
                                          setRejecting(open ? '' : row.id);
                                          setReason('');
                                          setReasonError('');
                                        }}
                                      >
                                        Từ chối
                                      </Button>
                                    </div>
                                    {open ? (
                                      <div className="maa-field maa-reject-form">
                                        <label className="form-label" htmlFor={`reject-${row.id}`}>
                                          Lý do từ chối
                                        </label>
                                        <Input
                                          id={`reject-${row.id}`}
                                          value={reason}
                                          error={Boolean(reasonError)}
                                          onChange={(event) => setReason(event.target.value)}
                                        />
                                        {reasonError ? (
                                          <p className="error" role="alert">
                                            {reasonError}
                                          </p>
                                        ) : null}
                                        <div className="maa-row">
                                          <Button
                                            variant="danger"
                                            size="sm"
                                            disabled={busy === row.id}
                                            onClick={() => submitReject(row)}
                                          >
                                            Xác nhận từ chối
                                          </Button>
                                          <Button variant="ghost" size="sm" onClick={() => setRejecting('')}>
                                            Huỷ
                                          </Button>
                                        </div>
                                      </div>
                                    ) : null}
                                    {rowError[row.id] ? (
                                      <p className="error" role="alert">
                                        {rowError[row.id]}
                                      </p>
                                    ) : null}
                                  </div>
                                ) : (
                                  <span className="maa-sm muted">Chỉ xem</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </Table>
                  </ScrollFrame>
                ) : null}
                <p className="maa-sm muted" style={{ marginTop: '10px' }}>
                  Người tạo đề xuất là agent, không phải người duyệt. Chấp nhận chỉ tạo việc làm tay; không có yêu cầu
                  thay đổi (CR) nào được tạo ở GĐ2.
                </p>
              </Card>
              {recent.length > 0 ? (
                <Card>
                  <h3>Đã xử lý hoặc hết hạn</h3>
                  <ScrollFrame>
                    <Table className="data-table maa-decided-table" aria-label="Đề xuất đã xử lý">
                      <thead>
                        <tr>
                          <th>Mã</th>
                          <th>Hành động</th>
                          <th>Khách / Ad account</th>
                          <th>Trạng thái</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recent.map((row) => (
                          <tr key={row.id}>
                            <td className="mono">{shortId(row.id)}</td>
                            <td>{actionSummary(row.action)}</td>
                            <td>
                              <span className="mono">{clientLabel(row)}</span>
                              <div className="maa-sm muted mono">{row.ad_account_id || NOT_SET}</div>
                            </td>
                            <td>
                              <ToneBadge view={statusView(effectiveStatus(row, now))} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  </ScrollFrame>
                </Card>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}

export function ApprovalsScreen() {
  return (
    <MetaAgentPageShell
      title="Hàng duyệt"
      subtitle="Đề xuất chờ quyết định. CA và CR có từ GĐC1 và GĐ3"
      featureEnabled={metaAgentApprovalsEnabled()}
      featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED"
    >
      <Body />
    </MetaAgentPageShell>
  );
}
