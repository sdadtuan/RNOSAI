/** Content Agent E11: API client for tự duyệt CA1. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-ca1-auto';

export type AutoLogRow = {
  id: string;
  content_item_id: string;
  mode: string | null;
  decision: string | null;
  trust_score: number | null;
  nearest_content_id: string | null;
  similarity: number | null;
  checks: Record<string, { pass?: boolean; reason?: string | null }>;
};

export type TrustScoreRow = {
  id: string;
  template_id: string | null;
  pillar_id: string | null;
  shadow_posts: number;
  agreement_rate: number | null;
  reject_rate: number | null;
  enabled: boolean;
  disabled_reason: string | null;
};

export type AutoJobRow = {
  id: string;
  state: string;
  auto_approved: boolean;
  caption?: string | null;
};

export function canViewCa1Auto(caps: string[]): boolean {
  return caps.includes('content_ca1_auto:view')
    || caps.includes('content_ca1_auto:manage')
    || caps.includes('content_ca1_auto:quick_takedown');
}

export function canManageCa1Auto(caps: string[]): boolean {
  return caps.includes('content_ca1_auto:manage');
}

export function canQuickTakedown(caps: string[]): boolean {
  return caps.includes('content_ca1_auto:quick_takedown');
}

export function autoLabel(autoApproved: boolean): string {
  return autoApproved ? 'tự duyệt' : '';
}

export function loadCa1Caps(token: string) {
  return consoleCall<{ caps: string[]; roles?: string[] }>(token, `${BASE}/me`);
}

export function listAutoJobs(token: string, clientId: string) {
  return consoleCall<{ rows: AutoJobRow[] }>(token, `${BASE}/jobs?client_id=${encodeURIComponent(clientId)}`);
}

export function listAutoLog(token: string, clientId: string) {
  return consoleCall<{ rows: AutoLogRow[] }>(token, `${BASE}/log?client_id=${encodeURIComponent(clientId)}`);
}

export function listTrustScores(token: string, clientId: string) {
  return consoleCall<{ rows: TrustScoreRow[] }>(token, `${BASE}/trust-scores?client_id=${encodeURIComponent(clientId)}`);
}

export function reenableTrust(token: string, id: string, reason: string) {
  return consoleCall(token, `${BASE}/trust-scores/${id}/reenable`, { method: 'POST', body: JSON.stringify({ reason }) });
}

export function quickTakedown(token: string, jobId: string, reason: string) {
  return consoleCall(token, `${BASE}/jobs/${jobId}/quick-takedown`, { method: 'POST', body: JSON.stringify({ reason }) });
}

export function cancelAutoJob(token: string, jobId: string, reason: string) {
  return consoleCall(token, `${BASE}/jobs/${jobId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
}
