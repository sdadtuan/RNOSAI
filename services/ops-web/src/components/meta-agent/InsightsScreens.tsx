'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { Button, Card, Select, StatCard, Table } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { toFailure, type ClientOption, type ConsoleFailure } from '@/lib/meta-agent/console';
import {
  metaAgentApprovalsEnabled,
  metaAgentBacktestEnabled,
  metaAgentChatEnabled,
  metaAgentClientReportEnabled,
  metaAgentGd2DashboardEnabled,
  metaAgentHealthEnabled,
  metaAgentMemoryEnabled,
  metaAgentRecommendationsEnabled,
  metaAgentShadowEnabled,
  metaAgentTrustEnabled,
} from '@/lib/meta-agent/flags';
import {
  agreementView,
  askChat,
  chatStateView,
  fetchAgentHealth,
  fetchBacktest,
  fetchChatInfo,
  fetchClientReport,
  fetchDashboardCard,
  fetchMemory,
  fetchShadow,
  fetchTrust,
  findSetting,
  memoryKindLabel,
  NOT_ENOUGH,
  passedView,
  rateText,
  ratioText,
  runStatusLabel,
  scoreView,
  settingText,
  upperFirst,
  usd,
  brandInitials,
  changeText,
  metricLabel,
  metricText,
  verifierView,
  weekLabel,
  whoText,
  type ChatAnswer,
  type ClientReport,
} from '@/lib/meta-agent/insights';
import { formatDateTime, maskPii, NOT_SET } from '@/lib/meta-agent/recommendations';
import { FailureNotice, FormField, OpenQuestion, ScrollFrame, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { ToneBadge } from './recommendation-parts';

const clientName = (clients: ClientOption[], id: string, name: string | null) =>
  (name ?? '').trim() || clients.find((c) => c.id === id)?.name || `Khách ${id.slice(0, 8)}`;

function ClientFilter({ id, value, onChange, clients, allLabel = 'Tất cả khách được xem' }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  clients: ClientOption[];
  allLabel?: string;
}) {
  return (
    <FormField id={id} label="Khách">
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{allLabel}</option>
        {clients.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

function ReadOnlyNote({ children }: { children: ReactNode }) {
  return (
    <div className="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed">
      <b>Chỉ xem</b>
      <span>{children}</span>
    </div>
  );
}

function Thresholds({ items, label }: { items: Array<{ key: string; label: string; text: string }>; label: string }) {
  return (
    <Card>
      <h3>{label}</h3>
      <ul className="maa-list" data-testid="maa-thresholds">
        {items.map((item) => (
          <li key={item.key}>
            {item.label}: <b>{item.text}</b> <span className="maa-param">{item.key}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Wrap({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ScrollFrame>
      <Table className="data-table maa-settings-table" aria-label={label}>
        {children}
      </Table>
    </ScrollFrame>
  );
}

function Loading<T>({ list, subject, children }: { list: { data: T | null; loading: boolean; failure: ConsoleFailure | null; reload: () => Promise<void> }; subject: string; children: (data: T) => ReactNode }) {
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure && !list.data) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject={subject} />;
  if (!list.data) return null;
  return <>{children(list.data)}</>;
}

/* ---------- Trust Score ---------- */

function TrustBody() {
  const [client, setClient] = useState('');
  const list = useLoader((token) => fetchTrust(token, { client_id: client }), true, client);
  return (
    <Loading list={list} subject="Trust Score">
      {({ rows, thresholds, clients, access }) => {
        const t = (key: string) => findSetting(thresholds, key);
        return (
          <>
            <ReadOnlyNote>
              Trust Score chỉ để đánh giá. Đạt ngưỡng không tự nâng mức tự chủ; GĐ2 tối đa L1 và mọi thay đổi vẫn cần người duyệt.
            </ReadOnlyNote>
            <Thresholds
              label="Ngưỡng Trust Score"
              items={[
                { key: 'trust_score.window_days', label: 'Cửa sổ', text: settingText(t('trust_score.window_days'), 'number', ' ngày') },
                { key: 'trust_score.min_decisions', label: 'Số quyết định tối thiểu', text: settingText(t('trust_score.min_decisions')) },
                { key: 'trust_score.min_acceptance_rate', label: 'Tỷ lệ chấp nhận tối thiểu', text: settingText(t('trust_score.min_acceptance_rate'), 'ratio') },
                { key: 'trust_score.min_improvement_72h_rate', label: 'Tỷ lệ cải thiện 72h tối thiểu', text: settingText(t('trust_score.min_improvement_72h_rate'), 'ratio') },
                { key: 'trust_score.worsen_tolerance_pct', label: 'Ngưỡng xấu đi cho phép', text: settingText(t('trust_score.worsen_tolerance_pct'), 'number', '%') },
              ]}
            />
            <Card>
              <h3>Trust Score theo ad account và loại hành động</h3>
              <p className="maa-sub muted">{access.scope === 'tenant' ? 'Mọi khách trong tenant.' : 'Chỉ các khách bạn được phân công.'} Mỗi dòng là lần tính mới nhất.</p>
              <div className="maa-form maa-form--inline">
                <ClientFilter id="trust-client" value={client} onChange={setClient} clients={clients} />
              </div>
              {list.failure ? <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="Trust Score" /> : null}
              {rows.length === 0 && !list.failure ? <p data-testid="maa-empty">Chưa có Trust Score nào{client ? ' cho khách này' : ''}.</p> : null}
              {rows.length > 0 ? (
                <Wrap label="Trust Score">
                  <thead>
                    <tr>
                      <th>Khách</th>
                      <th>Ad account</th>
                      <th>Hành động</th>
                      <th>Ngày tính</th>
                      <th>Trust Score</th>
                      <th>Chấp nhận</th>
                      <th>Cải thiện 72h</th>
                      <th>Rollback</th>
                      <th>Đồng thuận shadow</th>
                      <th>Cỡ mẫu</th>
                      <th>Đủ điều kiện</th>
                      <th>Ghi chú</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>{clientName(clients, row.client_id, row.client_name)}</td>
                        <td className="mono">{row.ad_account_id}</td>
                        <td>{row.action_type}</td>
                        <td className="maa-nowrap">{row.score_date}</td>
                        <td><ToneBadge view={scoreView(row.score)} /></td>
                        <td>{ratioText(row.acceptance_rate)} <span className="maa-sm muted">(n = {row.n_acceptance})</span></td>
                        <td>{ratioText(row.improve_72h_rate)} <span className="maa-sm muted">(n = {row.n_improvement})</span></td>
                        <td>{ratioText(row.rollback_rate)} <span className="maa-sm muted">(n = {row.n_rollback})</span></td>
                        <td>{ratioText(row.shadow_agreement_rate)} <span className="maa-sm muted">(n = {row.n_shadow})</span></td>
                        <td>{row.n_decisions} quyết định{row.weak_indicator ? <span className="maa-sm muted"> · chỉ báo yếu</span> : null}</td>
                        <td>{row.eligible ? 'Có' : 'Chưa'}</td>
                        <td className="maa-sm">{upperFirst(maskPii(row.reason)) || NOT_SET}{row.cb11_marked ? ` · CB-11: ${upperFirst(maskPii(row.cb11_reason))}` : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              ) : null}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function TrustScreen() {
  return (
    <MetaAgentPageShell title="Trust Score" subtitle="Mức tin cậy của đề xuất theo ad account, thành phần và cỡ mẫu" featureEnabled={metaAgentTrustEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_TRUST_ENABLED">
      <TrustBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Shadow ---------- */

function ShadowBody() {
  const [client, setClient] = useState('');
  const list = useLoader((token) => fetchShadow(token, { client_id: client }), true, client);
  return (
    <Loading list={list} subject="đối chiếu shadow">
      {({ rows, summary, thresholds, clients }) => {
        const t = (key: string) => findSetting(thresholds, key);
        return (
          <>
            <ReadOnlyNote>Shadow là đề xuất agent ghi lại để so với quyết định thật của người. Không có gì được thực thi.</ReadOnlyNote>
            <div className="maa-grid maa-grid--4 maa-summary-grid">
              <StatCard value={summary.total} label="Đề xuất shadow" accent="sky" />
              <StatCard value={summary.matched} label="Đã có quyết định thật" accent="warm" />
              <StatCard value={summary.agreed} label="Trùng quyết định" accent="won" />
              <StatCard value={rateText(summary.agreement)} label="Tỷ lệ đồng thuận" accent="hot" />
            </div>
            <Thresholds
              label="Ngưỡng shadow"
              items={[
                { key: 'shadow.match_window_hours', label: 'Cửa sổ khớp quyết định', text: settingText(t('shadow.match_window_hours'), 'number', ' giờ') },
                { key: 'shadow.min_days', label: 'Số ngày tối thiểu', text: `${settingText(t('shadow.min_days'), 'number', ' ngày')} (đã có ${summary.days} ngày)` },
                { key: 'shadow.min_agreement_rate', label: 'Tỷ lệ đồng thuận tối thiểu', text: settingText(t('shadow.min_agreement_rate'), 'ratio') },
              ]}
            />
            <Card>
              <h3>Đề xuất shadow và quyết định thật</h3>
              <div className="maa-form maa-form--inline">
                <ClientFilter id="shadow-client" value={client} onChange={setClient} clients={clients} />
              </div>
              {rows.length === 0 ? <p data-testid="maa-empty">Chưa có đề xuất shadow nào{client ? ' cho khách này' : ''}.</p> : null}
              {rows.length > 0 ? (
                <Wrap label="Đề xuất shadow">
                  <thead>
                    <tr>
                      <th>Khách</th>
                      <th>Đối tượng</th>
                      <th>Agent đề xuất</th>
                      <th>Lúc đề xuất</th>
                      <th>So với quyết định thật</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>{clientName(clients, row.client_id, row.client_name)}</td>
                        <td className="mono">{maskPii(row.object_ref) || NOT_SET}</td>
                        <td>{row.action}</td>
                        <td className="maa-nowrap">{formatDateTime(row.proposed_at)}</td>
                        <td><ToneBadge view={agreementView(row)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              ) : null}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function ShadowScreen() {
  return (
    <MetaAgentPageShell title="Shadow" subtitle="Đề xuất shadow so với quyết định thật" featureEnabled={metaAgentShadowEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_SHADOW_ENABLED">
      <ShadowBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Backtest ---------- */

function metricsText(metrics: unknown): string {
  if (!metrics || typeof metrics !== 'object') return NOT_SET;
  const entries = Object.entries(metrics as Record<string, unknown>);
  if (entries.length === 0) return NOT_SET;
  return entries.map(([key, value]) => `${key}: ${value === null ? NOT_SET : String(value)}`).join(' · ');
}

function BacktestBody() {
  const [client, setClient] = useState('');
  const list = useLoader((token) => fetchBacktest(token, { client_id: client }), true, client);
  return (
    <Loading list={list} subject="kết quả backtest">
      {({ rows, thresholds, clients }) => {
        const t = (key: string) => findSetting(thresholds, key);
        return (
          <>
            <ReadOnlyNote>
              Kết quả backtest do bộ máy Python ghi; trang này không chạy lại. Ngưỡng chưa chốt thì kết quả là &quot;Chưa chốt&quot;, không tính là đạt.
              GĐ2 tối đa L1, cột &quot;sẵn sàng L2&quot; chỉ để tham khảo.
            </ReadOnlyNote>
            <Thresholds
              label="Ngưỡng và bước replay"
              items={[
                { key: 'backtest.min_history_days', label: 'Số ngày lịch sử tối thiểu', text: settingText(t('backtest.min_history_days'), 'number', ' ngày') },
                { key: 'backtest.min_agreement_rate', label: 'Tỷ lệ đồng thuận tối thiểu', text: settingText(t('backtest.min_agreement_rate'), 'ratio') },
                { key: 'backtest.max_false_positive_rate', label: 'Tỷ lệ báo nhầm tối đa', text: settingText(t('backtest.max_false_positive_rate'), 'ratio') },
                { key: 'backtest.allow_cap_violations', label: 'Số lần vượt trần cho phép', text: settingText(t('backtest.allow_cap_violations')) },
                { key: 'backtest.step_minutes', label: 'Bước replay', text: settingText(t('backtest.step_minutes'), 'number', ' phút') },
                { key: 'backtest.max_steps', label: 'Số bước tối đa', text: settingText(t('backtest.max_steps')) },
              ]}
            />
            <Card>
              <h3>Lần chạy backtest</h3>
              <div className="maa-form maa-form--inline">
                <ClientFilter id="backtest-client" value={client} onChange={setClient} clients={clients} />
              </div>
              {rows.length === 0 ? <p data-testid="maa-empty">Chưa có lần chạy backtest nào{client ? ' cho khách này' : ''}.</p> : null}
              {rows.length > 0 ? (
                <Wrap label="Lần chạy backtest">
                  <thead>
                    <tr>
                      <th>Khách</th>
                      <th>Ad account</th>
                      <th>Luật / playbook</th>
                      <th>Phiên bản</th>
                      <th>Kỳ dữ liệu</th>
                      <th>Chỉ số</th>
                      <th>Kết quả</th>
                      <th>Sẵn sàng L2</th>
                      <th>Chạy lúc</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>{clientName(clients, row.client_id, row.client_name)}</td>
                        <td className="mono">{row.ad_account_id}</td>
                        <td className="mono">{row.rule_or_playbook}</td>
                        <td className="mono">{row.code_version}</td>
                        <td>{row.period_start || row.period_end ? `${formatDateTime(row.period_start)} → ${formatDateTime(row.period_end)}` : NOT_SET}</td>
                        <td className="maa-sm">{maskPii(metricsText(row.metrics))}</td>
                        <td><ToneBadge view={passedView(row.passed)} /> <span className="maa-sm muted">{maskPii(row.reason)}</span></td>
                        <td>{row.l2_ready ? 'Có (không dùng ở GĐ2)' : 'Chưa'}</td>
                        <td className="maa-nowrap">{formatDateTime(row.run_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              ) : null}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function BacktestScreen() {
  return (
    <MetaAgentPageShell title="Backtest" subtitle="Kết quả chạy lại luật trên dữ liệu cũ, chỉ đọc" featureEnabled={metaAgentBacktestEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_BACKTEST_ENABLED">
      <BacktestBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Sức khoẻ agent ---------- */

function HealthBody() {
  const list = useLoader((token) => fetchAgentHealth(token), true, 'health');
  return (
    <Loading list={list} subject="sức khoẻ agent">
      {({ runs, recent, roles, verifier, llm }) => {
        const count = (status: string) => runs.find((r) => r.status === status)?.n ?? 0;
        const blocked = verifier.reduce((sum, row) => sum + row.blocked, 0);
        return (
          <>
            <ReadOnlyNote>Số liệu tháng này của tenant bạn (NFR-O.4). Không hiện tên người dùng, không hiện tên mô hình.</ReadOnlyNote>
            <div className="maa-grid maa-grid--4 maa-summary-grid">
              <StatCard value={count('completed')} label="Vòng chạy hoàn tất" accent="won" />
              <StatCard value={count('failed') + count('cancelled')} label="Vòng lỗi hoặc huỷ" accent="hot" />
              <StatCard value={blocked} label="Verifier chặn" accent="warm" />
              <StatCard value={usd(llm.tenant_month_usd)} label={`Chi phí LLM tháng (trần ${usd(llm.tenant_month_cap_usd)})`} accent="sky" />
            </div>
            <Card>
              <h3>Vòng chạy gần đây</h3>
              {recent.length === 0 ? <p data-testid="maa-empty">Chưa có vòng chạy nào.</p> : (
                <Wrap label="Vòng chạy gần đây">
                  <thead>
                    <tr><th>Playbook</th><th>Trạng thái</th><th>Quyết định</th><th>Bắt đầu</th><th>Kết thúc</th></tr>
                  </thead>
                  <tbody>
                    {recent.map((row) => (
                      <tr key={row.id}>
                        <td className="mono">{row.playbook_code}</td>
                        <td>{runStatusLabel(row.status)}{row.failed ? ' · có lỗi' : ''}</td>
                        <td>{row.decision ?? NOT_SET}</td>
                        <td className="maa-nowrap">{formatDateTime(row.started_at)}</td>
                        <td className="maa-nowrap">{formatDateTime(row.finished_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              )}
            </Card>
            <div className="maa-grid maa-grid--2">
              <Card>
                <h3>Vai trò agent</h3>
                {roles.length === 0 ? <p>Chưa có lượt chạy vai trò nào trong tháng.</p> : (
                  <Wrap label="Vai trò agent">
                    <thead><tr><th>Vai trò</th><th>Kết luận</th><th>Số lượt</th></tr></thead>
                    <tbody>
                      {roles.map((row) => (
                        <tr key={`${row.role_name}-${row.verdict}`}><td>{row.role_name}</td><td>{row.verdict}</td><td>{row.n}</td></tr>
                      ))}
                    </tbody>
                  </Wrap>
                )}
              </Card>
              <Card>
                <h3>Verifier theo loại báo cáo</h3>
                {verifier.length === 0 ? <p>Chưa có lượt kiểm nào trong tháng.</p> : (
                  <Wrap label="Verifier">
                    <thead><tr><th>Loại báo cáo</th><th>Đã kiểm</th><th>Bị chặn</th></tr></thead>
                    <tbody>
                      {verifier.map((row) => (
                        <tr key={row.report_kind}><td>{row.report_kind}</td><td>{row.total}</td><td>{row.blocked}</td></tr>
                      ))}
                    </tbody>
                  </Wrap>
                )}
              </Card>
            </div>
            <Card>
              <h3>Chi phí LLM theo vai trò (tháng này)</h3>
              {llm.by_role.length === 0 ? <p>Chưa có chi phí LLM nào trong tháng.</p> : (
                <Wrap label="Chi phí LLM theo vai trò">
                  <thead><tr><th>Vai trò</th><th>Loại dùng</th><th>Số lần gọi</th><th>Chi phí</th></tr></thead>
                  <tbody>
                    {llm.by_role.map((row) => (
                      <tr key={`${row.role_name}-${row.usage_kind}`}>
                        <td>{row.role_name}</td>
                        <td>{row.usage_kind === 'chat' ? 'Chat' : 'Nền'}</td>
                        <td>{row.calls}</td>
                        <td>{usd(row.cost_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              )}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function AgentHealthScreen() {
  return (
    <MetaAgentPageShell title="Sức khoẻ agent" subtitle="Vòng chạy, vai trò, Verifier và chi phí LLM" featureEnabled={metaAgentHealthEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_AGENT_HEALTH_ENABLED">
      <HealthBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Chat ---------- */

function ChatBody() {
  const info = useLoader((token) => fetchChatInfo(token), true, 'chat');
  const [question, setQuestion] = useState('');
  const [client, setClient] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [answer, setAnswer] = useState<ChatAnswer | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!question.trim()) {
      setError('Nhập câu hỏi.');
      return;
    }
    const token = getAccessToken();
    if (!token) {
      setError('Chưa đăng nhập. Đăng nhập lại.');
      return;
    }
    setSending(true);
    setError('');
    try {
      setAnswer(await askChat(token, { question: question.trim(), client_id: client || undefined }));
    } catch (err) {
      const failure = toFailure(err);
      setError(failure.code === 'chat_quota_reached' ? 'Đã hết hạn mức chat tháng này.' : failure.code === 'chat_quota_unset' ? 'Hạn mức chat của vai trò bạn chưa chốt.' : failure.text);
    } finally {
      setSending(false);
    }
  }

  return (
    <Loading list={info} subject="chat">
      {({ quota, state, clients }) => {
        const stopped = state === 'stopped' || state === null;
        return (
          <>
            <ReadOnlyNote>
              Chat chỉ đọc: không tạo đề xuất, không đổi cài đặt, không gửi gì lên Meta. Bản này dùng mô hình giả, không gọi LLM thật. Mô hình do
              hệ thống cố định, không có chỗ chọn.
            </ReadOnlyNote>
            <Card>
              <h3>Hạn mức chat của bạn (tháng này)</h3>
              {quota.length === 0 ? <p data-testid="maa-chat-quota-unset">Vai trò của bạn chưa có hạn mức chat ({NOT_SET}).</p> : (
                <Wrap label="Hạn mức chat của bạn">
                  <thead><tr><th>Vai trò</th><th>Hạn mức</th><th>Đã dùng</th><th>Tỷ lệ</th><th>Trạng thái</th></tr></thead>
                  <tbody>
                    {quota.map((row) => (
                      <tr key={row.role}>
                        <td className="mono">{row.role}</td>
                        <td>{usd(row.cap_usd)}</td>
                        <td>{usd(row.spent_usd)}</td>
                        <td>{ratioText(row.ratio, NOT_SET)}</td>
                        <td><ToneBadge view={chatStateView(row.state)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              )}
              <p className="maa-sm muted">Hạn mức đọc từ <span className="maa-param">agents.role_monthly_cap_usd</span>.</p>
            </Card>
            <Card>
              <h3>Hỏi agent</h3>
              <form className="maa-form" onSubmit={submit}>
                <ClientFilter id="chat-client" value={client} onChange={setClient} clients={clients} allLabel="Mọi khách được xem" />
                <FormField id="chat-question" label="Câu hỏi" error={error}>
                  <textarea
                    id="chat-question"
                    className="input"
                    rows={3}
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'chat-question-error' : undefined}
                  />
                </FormField>
                <div className="maa-row">
                  <Button type="submit" disabled={sending || stopped}>
                    {sending ? 'Đang hỏi…' : 'Hỏi'}
                  </Button>
                </div>
              </form>
              {answer ? (
                <div className="maa-callout maa-callout--info" role="status" data-testid="maa-chat-answer">
                  <b>Trả lời (mô hình giả)</b>
                  <span style={{ whiteSpace: 'pre-line' }}>{maskPii(answer.answer)}</span>
                </div>
              ) : null}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function ChatScreen() {
  return (
    <MetaAgentPageShell title="Chat với agent" subtitle="Hỏi số liệu bạn được xem, chỉ đọc" featureEnabled={metaAgentChatEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_CHAT_ENABLED">
      <ChatBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Bộ nhớ khách ---------- */

function MemoryBody() {
  const [client, setClient] = useState('');
  const [kind, setKind] = useState('');
  const list = useLoader((token) => fetchMemory(token, { client_id: client, kind }), true, `${client}|${kind}`);
  return (
    <Loading list={list} subject="bộ nhớ khách">
      {({ rows, kinds, settings, clients }) => {
        const retention = settingText(findSetting(settings, 'memory.retention_days'), 'number', ' ngày');
        return (
          <>
            <ReadOnlyNote>Bộ nhớ chỉ dùng để xếp hạng đề xuất, riêng từng tenant, không đổi chính sách. Trang này chỉ đọc.</ReadOnlyNote>
            <Card>
              <h3>Bộ nhớ theo khách</h3>
              <p className="maa-sub muted">
                Thời gian lưu: <b>{retention}</b> <span className="maa-param">memory.retention_days</span>. Lọc khách do máy chủ làm.
              </p>
              <div className="maa-form maa-form--inline">
                <ClientFilter id="memory-client" value={client} onChange={setClient} clients={clients} />
                <FormField id="memory-kind" label="Loại">
                  <Select id="memory-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                    <option value="">Tất cả</option>
                    {kinds.map((item) => (
                      <option key={item} value={item}>{memoryKindLabel(item)}</option>
                    ))}
                  </Select>
                </FormField>
              </div>
              {rows.length === 0 ? <p data-testid="maa-empty">Chưa có mục bộ nhớ nào{client || kind ? ' khớp bộ lọc' : ''}.</p> : null}
              {rows.length > 0 ? (
                <Wrap label="Bộ nhớ khách">
                  <thead>
                    <tr><th>Khách</th><th>Loại</th><th>Nội dung</th><th>Nguồn</th><th>Phiên bản</th><th>Lưu đến</th><th>Tạo lúc</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>{clientName(clients, row.client_id, row.client_name)}</td>
                        <td>{memoryKindLabel(row.kind)}</td>
                        <td>{maskPii(row.summary) || NOT_SET}</td>
                        <td>{row.source === 'human' ? 'Người nhập' : 'Hệ thống'} <span className="maa-sm muted mono">{maskPii(row.source_ref)}</span></td>
                        <td>{row.version}</td>
                        <td className="maa-nowrap">{row.retention_until ? formatDateTime(row.retention_until) : NOT_SET}</td>
                        <td className="maa-nowrap">{formatDateTime(row.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Wrap>
              ) : null}
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

export function MemoryScreen() {
  return (
    <MetaAgentPageShell title="Bộ nhớ khách" subtitle="Mục tiêu, tham chiếu và quyết định agent đã ghi nhớ theo khách" featureEnabled={metaAgentMemoryEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_MEMORY_ENABLED">
      <MemoryBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Báo cáo khách ---------- */

function ReportA4({ report }: { report: ClientReport }) {
  const currency = report.summary.currency;
  const effect = report.effectiveness;
  return (
    <div className="maa-a4" data-testid="maa-report-a4">
      <div className="maa-a4__head">
        <div className="maa-logo" style={{ background: report.brand.color ?? 'var(--forest)', width: 40, height: 40 }} aria-hidden="true">
          {brandInitials(report.brand.name)}
        </div>
        <div className="maa-a4__title">
          <h1>Báo cáo tuần {weekLabel(report.week)}</h1>
          <div className="maa-sm muted">
            {report.brand.name ?? `Tên white-label: ${NOT_SET}`} · gửi {report.client_name ?? NOT_SET}
          </div>
        </div>
        <ToneBadge view={verifierView(report.verifier.status)} />
      </div>

      <h2>Tóm tắt</h2>
      {report.summary.mixed_currency ? (
        <p className="maa-sm muted" data-testid="maa-report-mixed-currency">
          Khách có ad account ở nhiều tiền tệ; số tiền không được cộng gộp nên để &quot;{NOT_ENOUGH}&quot;.
        </p>
      ) : null}
      <ScrollFrame>
        <Table className="data-table maa-report-summary" aria-label="Tóm tắt chỉ số">
          <thead>
            <tr>
              <th>Chỉ số</th>
              <th>Tuần này</th>
              <th>Tuần trước</th>
            </tr>
          </thead>
          <tbody>
            {report.summary.rows.map((metric) => (
              <tr key={metric.key}>
                <td>{metricLabel(metric.key)}</td>
                <td className="maa-nowrap">{metricText(metric, 'current', currency)}</td>
                <td className="maa-nowrap">{metricText(metric, 'previous', currency)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </ScrollFrame>

      <h2>1. Tuần này đã đổi gì</h2>
      {report.changes.length === 0 ? (
        <p data-testid="maa-report-no-changes">Tuần này chưa có thay đổi nào được duyệt và làm.</p>
      ) : (
        <ScrollFrame>
          <Table className="data-table" aria-label="Tuần này đã đổi gì">
            <thead>
              <tr>
                <th>Đối tượng</th>
                <th>Cũ → mới</th>
                <th>Lý do</th>
                <th>Ai làm</th>
              </tr>
            </thead>
            <tbody>
              {report.changes.map((change, index) => (
                <tr key={`${change.object_id}-${index}`}>
                  <td>
                    <span className="mono">{change.object_id || NOT_SET}</span>
                    <div className="maa-sm muted">{change.type}</div>
                  </td>
                  <td className="maa-nowrap">{changeText(change, currency)}</td>
                  <td>{upperFirst(maskPii(change.reason)) || NOT_SET}</td>
                  <td>{whoText(change)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </ScrollFrame>
      )}

      <h2>2. Vì sao</h2>
      <p data-testid="maa-report-why">{report.why?.length ? report.why.map((text) => upperFirst(maskPii(text))).join(' ') : NOT_ENOUGH}</p>

      <h2>
        3. Kết quả sau thay đổi <span className="maa-weak">Chỉ báo yếu · mức tin cậy thấp</span>
      </h2>
      <p data-testid="maa-report-result">
        {report.result.text ? upperFirst(maskPii(report.result.text)) : NOT_ENOUGH}. Đây là so sánh trước/sau, <b>không chứng minh nhân quả</b>; chưa có nhóm
        đối chứng (holdout) nên không có câu &quot;nhờ agent mà…&quot;.
      </p>

      <h2>4. Bước tiếp theo</h2>
      {report.next_steps.length === 0 ? (
        <p data-testid="maa-report-next-empty">Chưa có đề xuất nào đang chờ duyệt.</p>
      ) : (
        <ul data-testid="maa-report-next">
          {report.next_steps.map((step, index) => (
            <li key={`${step.object_id}-${index}`}>
              Xem xét đề xuất cho <span className="mono">{step.object_id || NOT_SET}</span>: {upperFirst(maskPii(step.reason)) || NOT_SET}
            </li>
          ))}
        </ul>
      )}

      <h2>Hiệu quả của agent</h2>
      <p className="maa-sm" data-testid="maa-report-effect">
        Đề xuất tuần: {effect.total} · chấp nhận: {effect.accepted} ({rateText(effect.acceptance)}) · từ chối: {effect.rejected} · hoãn: {effect.postponed}. Mọi thay đổi do
        người duyệt và làm thủ công; agent chỉ đề xuất.
      </p>
      <p className="maa-sm muted" style={{ marginTop: 24, borderTop: '1px solid var(--surface-border)', paddingTop: 8 }}>
        Thời gian theo múi giờ {typeof report.timezone === 'string' ? report.timezone : NOT_SET}. Báo cáo không chứa dữ liệu cá nhân.
      </p>
    </div>
  );
}

function ReportBody() {
  const [client, setClient] = useState('');
  const list = useLoader((token) => fetchClientReport(token, { client_id: client }), true, client);
  return (
    <Loading list={list} subject="báo cáo khách">
      {({ report, clients }) => (
        <>
          <div className="maa-no-print">
            <ReadOnlyNote>
              Bản xem trước báo cáo gửi khách (white-label, A4). Câu chữ theo mẫu, số liệu từ hệ thống; số nào chưa có hiện &quot;{NOT_ENOUGH}&quot; hoặc
              &quot;{NOT_SET}&quot;. Trang này không gửi gì cho khách.
            </ReadOnlyNote>
          </div>
          <Card className="maa-no-print">
            <div className="maa-form maa-form--inline">
              <ClientFilter id="report-client" value={client} onChange={setClient} clients={clients} allLabel="Chọn khách" />
            </div>
            {!report ? <p data-testid="maa-empty">Chọn một khách để xem báo cáo.</p> : null}
          </Card>
          {report ? (
            <>
              <div className="maa-row maa-no-print" style={{ margin: '12px 0' }}>
                <Button size="sm" onClick={() => window.print()}>
                  In / Lưu PDF (A4)
                </Button>
                <span className="maa-sm muted">In từ trình duyệt. Báo cáo dạng kể, white-label; tuần {weekLabel(report.week)}.</span>
              </div>
              <ReportA4 report={report} />
              <Card className="maa-no-print" data-testid="maa-report-internal">
                <h3>Nội bộ (không in, không gửi khách)</h3>
                <p className="maa-sm muted">
                  Trust Score: {report.trust.rows} dòng, {report.trust.scored} dòng đã có điểm. Đang chờ duyệt: {report.effectiveness.pending} · Hết hạn:{' '}
                  {report.effectiveness.expired}.
                </p>
              </Card>
            </>
          ) : null}
        </>
      )}
    </Loading>
  );
}

export function ClientReportScreen() {
  return (
    <MetaAgentPageShell title="Báo cáo khách" subtitle="Báo cáo dạng kể và hiệu quả agent" featureEnabled={metaAgentClientReportEnabled()} featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_CLIENT_REPORT_ENABLED">
      <ReportBody />
    </MetaAgentPageShell>
  );
}

/* ---------- Dashboard GĐ2 (/meta/agent/dashboard) ---------- */

function DashboardBody() {
  const list = useLoader((token) => fetchDashboardCard(token), true, 'card');
  const pages: Array<[boolean, string, string]> = [
    [metaAgentRecommendationsEnabled(), '/meta/agent/recommendations', 'Đề xuất & hành động'],
    [metaAgentApprovalsEnabled(), '/meta/agent/approvals', 'Hàng duyệt'],
    [metaAgentTrustEnabled(), '/meta/agent/trust', 'Trust Score'],
    [metaAgentShadowEnabled(), '/meta/agent/shadow', 'Shadow'],
    [metaAgentBacktestEnabled(), '/meta/agent/backtest', 'Backtest'],
    [metaAgentHealthEnabled(), '/meta/agent/agent-health', 'Sức khoẻ agent'],
    [metaAgentClientReportEnabled(), '/meta/agent/reports/client', 'Báo cáo khách'],
  ];
  const links = pages.filter(([enabled]) => enabled);
  return (
    <Loading list={list} subject="dashboard GĐ2">
      {({ proposals, trust, llm_month_usd, access }) => (
        <>
          <ReadOnlyNote>Tóm tắt GĐ2 của tenant trong tháng này. Đề xuất chưa thực thi; Trust Score không tự nâng mức tự chủ (tối đa L1).</ReadOnlyNote>
          <Card data-testid="maa-gd2-card">
            <h3>Agent GĐ2 · tháng này</h3>
            <div className="maa-grid maa-grid--4 maa-summary-grid">
              <StatCard value={proposals.total} label={`Đề xuất tháng này (${proposals.pending} chờ duyệt)`} accent="sky" />
              <StatCard
                value={proposals.acceptance ? `${ratioText(proposals.acceptance.value, NOT_SET)} (n = ${proposals.acceptance.n})` : NOT_SET}
                label="Tỷ lệ chấp nhận"
                accent="won"
              />
              <StatCard value={trust.scored > 0 ? `${trust.scored}/${trust.rows}` : NOT_SET} label="Trust Score đã có điểm" accent="warm" />
              {access.can_view_llm ? <StatCard value={usd(llm_month_usd)} label="Chi phí LLM tháng" accent="hot" /> : null}
            </div>
          </Card>
          {links.length ? (
            <Card>
              <h3>Trang GĐ2 đang bật</h3>
              <ul className="maa-sm" data-testid="maa-gd2-links">
                {links.map(([, href, label]) => (
                  <li key={href}>
                    <a href={href}>{label}</a>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      )}
    </Loading>
  );
}

export function Gd2DashboardScreen() {
  return (
    <MetaAgentPageShell
      title="Dashboard agent"
      subtitle="Tóm tắt GĐ2 tháng này"
      featureEnabled={metaAgentGd2DashboardEnabled()}
      featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_GD2_DASHBOARD_ENABLED"
    >
      <DashboardBody />
    </MetaAgentPageShell>
  );
}
