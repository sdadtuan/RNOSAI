'use client';

import { useEffect, useState } from 'react';
import { Button, Card, Input } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import {
  canProposeBoost,
  canViewInsights,
  cancelBoost,
  confirmBoost,
  listBoostProposals,
  listInsightPosts,
  loadInsightsCaps,
  loadRanking,
  loadWeeklyReport,
  rejectBoost,
  type BoostProposal,
  type InsightPost,
  type RankedPost,
  type WeeklyReport,
} from '@/lib/meta-agent/content-insights';

export function ContentInsightsPanels({
  caps,
  posts,
  ranking,
  reasons,
  proposals,
  report,
  insightsEnabled,
  onConfirm,
  onReject,
  onCancel,
  actionError,
}: {
  caps: string[];
  posts: InsightPost[];
  ranking: RankedPost[];
  reasons: string[];
  proposals: BoostProposal[];
  report: WeeklyReport | null;
  insightsEnabled: boolean;
  onConfirm?: (proposalId: string, body: { ad_account_id: string; daily_budget: number; duration_days: number }) => void;
  onReject?: (proposalId: string, reason: string) => void;
  onCancel?: (proposalId: string, reason: string, manualCampaignCreated: boolean) => void;
  actionError?: string;
}) {
  if (!insightsEnabled) return null;
  const propose = canProposeBoost(caps);
  return (
    <div className="content-insights-grid" style={{ display: 'grid', gap: 16 }}>
      <Card>
        <h2>Insights theo bài</h2>
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr><th>Kênh</th><th>Bài</th><th>Reach</th><th>Tương tác</th><th>Click</th></tr>
            </thead>
            <tbody>
              {posts.map((row) => (
                <tr key={row.id}>
                  <td>{row.channel}</td>
                  <td>{row.meta_object_id}</td>
                  <td>{row.metrics.reach == null ? '—' : String(row.metrics.reach)}</td>
                  <td>{row.metrics.engagement == null ? '—' : String(row.metrics.engagement)}</td>
                  <td>{row.metrics.clicks == null ? '—' : String(row.metrics.clicks)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card>
        <h2>Xếp hạng theo pillar</h2>
        {reasons.map((reason) => <p key={reason}>{reason}</p>)}
        <ul>
          {ranking.map((row) => (
            <li key={row.job_id}>
              {row.objective ?? 'không pillar'} · {row.rank_metric ?? '—'} · trung vị {row.client_median ?? '—'} · {row.percentile ?? '—'}
              {row.reason ? ` · ${row.reason}` : ''}
            </li>
          ))}
        </ul>
      </Card>
      {actionError ? <p>{actionError}</p> : null}
      <Card>
        <h2>Đề xuất boost</h2>
        {proposals.map((row) => (
          <div key={row.id} style={{ borderTop: '1px solid #ddd', padding: '8px 0' }}>
            <p>{row.status}{row.requires_ca3 ? ' · CA3' : ''}{row.ai_disclosure_required ? ' · khai báo AI: cần kiểm' : ''}</p>
            <p>
              {row.caption_excerpt || 'Chưa có trích nội dung'}
              {row.channel ? ` · ${row.channel}` : ''}
              {row.permalink ? (
                <>
                  {' · '}
                  <a href={row.permalink}>{row.permalink}</a>
                </>
              ) : null}
            </p>
            <p>
              {row.rank_metric ?? 'metric'} {row.rank_value ?? '—'} · trung vị {row.client_median ?? '—'} · percentile {row.percentile ?? '—'}
            </p>
            <p>
              {row.daily_budget != null ? `${row.daily_budget}${row.currency ? ` ${row.currency}` : ''}` : 'Chưa có ngân sách'}
              {row.blocked_reason ? ` · ${row.blocked_reason}` : ''}
            </p>
            {row.manual_note ? <p>{row.manual_note}</p> : null}
            {row.cr_id ? <p>CR {row.cr_id}</p> : null}
            {propose && row.status === 'PROPOSED' ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  onConfirm?.(row.id, {
                    ad_account_id: String(data.get('ad_account_id') || ''),
                    daily_budget: Number(data.get('daily_budget') || 0),
                    duration_days: Number(data.get('duration_days') || 0),
                  });
                }}
              >
                <Input name="ad_account_id" placeholder="Ad account" />
                <Input name="daily_budget" placeholder="Ngân sách ngày" />
                <Input name="duration_days" placeholder="Số ngày" />
                <Input name="reason" placeholder="Lý do từ chối" />
                <Button type="submit">Xác nhận đề xuất</Button>
                <Button
                  type="button"
                  onClick={(event) => {
                    const form = event.currentTarget.form;
                    const reason = form ? String(new FormData(form).get('reason') || '') : '';
                    onReject?.(row.id, reason);
                  }}
                >
                  Từ chối
                </Button>
              </form>
            ) : null}
            {propose && row.status === 'CR_PENDING_MANUAL' ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const reason = String(data.get('cancel_reason') || '');
                  const noCampaign = data.get('manual_campaign_created') === 'false';
                  onCancel?.(row.id, reason, !noCampaign);
                }}
              >
                <Input name="cancel_reason" placeholder="Lý do huỷ" />
                <label>
                  <input type="checkbox" name="manual_campaign_created" value="false" />
                  Chưa tạo chiến dịch thủ công
                </label>
                <Button type="submit">Huỷ xác nhận</Button>
              </form>
            ) : null}
          </div>
        ))}
      </Card>
      <Card>
        <h2>Báo cáo tuần content</h2>
        {(report?.sentences ?? []).map((line) => <p key={line}>{line}</p>)}
        {(report?.published ?? []).filter((row) => row.auto_approved).map((row) => (
          <p key={`auto-${row.job_id}`}>tự duyệt · {row.job_id}</p>
        ))}
        {(report?.boost_results ?? []).map((row) => (
          <p key={row.proposal_id}>{row.label} · độ tin cậy {row.confidence}</p>
        ))}
      </Card>
    </div>
  );
}

export function ContentInsightsScreen() {
  const [caps, setCaps] = useState<string[]>([]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [clientId, setClientId] = useState('');
  const [posts, setPosts] = useState<InsightPost[]>([]);
  const [ranking, setRanking] = useState<RankedPost[]>([]);
  const [reasons, setReasons] = useState<string[]>([]);
  const [proposals, setProposals] = useState<BoostProposal[]>([]);
  const [report, setReport] = useState<WeeklyReport | null>(null);
  const [insightsEnabled, setInsightsEnabled] = useState(false);
  const [actionError, setActionError] = useState('');
  useEffect(() => {
    if (!metaAgentContentEnabled()) return;
    const token = getAccessToken();
    if (!token) return;
    loadInsightsCaps(token)
      .then((body) => {
        setCaps(body.caps ?? []);
        setInsightsEnabled(true);
      })
      .catch((error: unknown) => {
        if (error instanceof ConsoleApiError && error.kind === 'flag_off') setInsightsEnabled(false);
      });
    listClients(token).then((body) => setClients(body.rows ?? [])).catch(() => undefined);
  }, []);

  useEffect(() => {
    const token = getAccessToken();
    if (!token || !clientId || !insightsEnabled) return;
    listInsightPosts(token, clientId).then((body) => setPosts(body.posts ?? [])).catch(() => undefined);
    loadRanking(token, clientId).then((body) => {
      setRanking(body.posts ?? []);
      setReasons(body.reasons ?? []);
    }).catch(() => undefined);
    listBoostProposals(token, clientId).then((body) => setProposals(body.proposals ?? [])).catch(() => undefined);
    loadWeeklyReport(token, clientId).then((body) => setReport(body)).catch(() => undefined);
  }, [clientId, insightsEnabled]);

  if (!metaAgentContentEnabled()) return <p>Content Agent đang tắt.</p>;
  if (!insightsEnabled) return <p>Hiệu quả content đang tắt.</p>;
  if (!canViewInsights(caps) && caps.length > 0) return <p>Không đủ quyền xem insights.</p>;

  return (
    <main style={{ padding: 16, maxWidth: 1440 }}>
      <h1>Hiệu quả content</h1>
      <select value={clientId} onChange={(event) => setClientId(event.target.value)}>
        <option value="">Chọn khách</option>
        {clients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}
      </select>
      <ContentInsightsPanels
        caps={caps}
        posts={posts}
        ranking={ranking}
        reasons={reasons}
        proposals={proposals}
        report={report}
        insightsEnabled={insightsEnabled}
        actionError={actionError}
        onConfirm={(proposalId, body) => {
          const token = getAccessToken();
          if (!token) return;
          confirmBoost(token, proposalId, body).then(() => {
            setActionError('');
            return listBoostProposals(token, clientId).then((next) => setProposals(next.proposals ?? []));
          }).catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : 'Không xác nhận được');
          });
        }}
        onReject={(proposalId, rejectReason) => {
          const token = getAccessToken();
          if (!token) return;
          rejectBoost(token, proposalId, rejectReason).then(() => {
            setActionError('');
            return listBoostProposals(token, clientId).then((next) => setProposals(next.proposals ?? []));
          }).catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : 'Không từ chối được');
          });
        }}
        onCancel={(proposalId, reason, manualCampaignCreated) => {
          const token = getAccessToken();
          if (!token) return;
          if (!reason.trim()) {
            setActionError('Cần nhập lý do huỷ');
            return;
          }
          if (manualCampaignCreated) {
            setActionError('Không huỷ vì chưa xác nhận là chưa tạo chiến dịch thủ công');
            return;
          }
          cancelBoost(token, proposalId, reason.trim(), false).then(() => {
            setActionError('');
            return listBoostProposals(token, clientId).then((next) => setProposals(next.proposals ?? []));
          }).catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : 'Không huỷ được');
          });
        }}
      />
      <style>{`
        @media (max-width: 390px) {
          .content-insights-grid table { font-size: 12px; }
          main { padding: 8px; }
        }
      `}</style>
    </main>
  );
}
