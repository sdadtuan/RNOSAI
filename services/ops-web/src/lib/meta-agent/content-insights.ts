/** Content Agent E10: API client for Hiệu quả content. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-insights';

export type InsightPost = {
  id: string;
  job_id: string | null;
  target_id: string;
  channel: string;
  meta_object_id: string;
  date: string;
  metrics: Record<string, unknown>;
};

export type RankedPost = {
  job_id: string;
  channel: string;
  objective: string | null;
  rank_metric: string | null;
  rank_value: number | null;
  client_median: number | null;
  percentile: number | null;
  eligible_for_boost: boolean;
  reason: string | null;
};

export type BoostProposal = {
  id: string;
  job_id: string;
  status: string;
  requires_ca3: boolean;
  ai_disclosure_required: boolean;
  ai_disclosure_note: string | null;
  blocked_reason: string | null;
  cr_id: string | null;
  manual_note: string | null;
  ad_account_id: string | null;
  daily_budget: number | null;
  duration_days: number | null;
  currency?: string | null;
  caption_excerpt?: string | null;
  channel?: string | null;
  permalink?: string | null;
  rank_metric?: string | null;
  rank_value?: number | null;
  client_median?: number | null;
  percentile?: number | null;
};

export type WeeklyReport = {
  sentences: string[];
  published: Array<{ job_id: string; channel: string; auto_approved?: boolean }>;
  boost_results: Array<{ proposal_id: string; label: string; confidence: string }>;
  limits: string[];
};

export type InsightsCaps = { caps: string[]; client_scope: '*' | string[]; insights_enabled?: boolean };

export function canViewInsights(caps: string[]): boolean {
  return caps.includes('content_insights:view') || caps.includes('content_boost:propose');
}

export function canProposeBoost(caps: string[]): boolean {
  return caps.includes('content_boost:propose');
}

export function loadInsightsCaps(token: string) {
  return consoleCall<{ ok: boolean } & InsightsCaps>(token, `${BASE}/me`);
}

export function listInsightPosts(token: string, clientId: string) {
  return consoleCall<{ ok: boolean; posts: InsightPost[] }>(token, `${BASE}/posts?client_id=${encodeURIComponent(clientId)}`);
}

export function loadRanking(token: string, clientId: string, channel?: string) {
  const extra = channel ? `&channel=${encodeURIComponent(channel)}` : '';
  return consoleCall<{ ok: boolean; posts: RankedPost[]; reasons: string[] }>(
    token, `${BASE}/ranking?client_id=${encodeURIComponent(clientId)}${extra}`,
  );
}

export function listBoostProposals(token: string, clientId: string) {
  return consoleCall<{ ok: boolean; proposals: BoostProposal[] }>(
    token, `${BASE}/boost-proposals?client_id=${encodeURIComponent(clientId)}`,
  );
}

export function confirmBoost(token: string, id: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/boost-proposals/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function rejectBoost(token: string, id: string, reason: string) {
  return consoleCall(token, `${BASE}/boost-proposals/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export function cancelBoost(token: string, id: string, reason: string, manualCampaignCreated: boolean) {
  return consoleCall(token, `${BASE}/boost-proposals/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason, manual_campaign_created: manualCampaignCreated }),
  });
}

export function loadWeeklyReport(token: string, clientId: string, week?: string) {
  const extra = week ? `&week=${encodeURIComponent(week)}` : '';
  return consoleCall<{ ok: boolean } & WeeklyReport>(
    token, `${BASE}/report/weekly?client_id=${encodeURIComponent(clientId)}${extra}`,
  );
}
