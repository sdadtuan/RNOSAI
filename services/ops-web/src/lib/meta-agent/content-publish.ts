/** Content Agent E8: API client for Lịch đăng. The browser sends only the Bearer token. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-publish';

export type PublishAttempt = {
  id: string;
  attempt_no: number;
  step: string;
  request_method: string | null;
  request_path: string | null;
  outcome: string;
  error_code: string | null;
};

export type PublishJob = {
  id: string;
  client_id: string;
  content_item_id: string;
  variant_id: string | null;
  target_id: string;
  channel: string;
  format: string | null;
  planned_at: string | null;
  mode: string;
  state: string;
  hold_reason: string | null;
  permalink: string | null;
  published_at: string | null;
  delay_seconds: number | null;
  ai_disclosure_required: boolean;
  ai_disclosure_verified: boolean;
  ai_disclosure_method: string | null;
  attempt_count: number;
  last_error_code: string | null;
  last_attempt?: PublishAttempt | null;
  attempts?: PublishAttempt[];
};

export type PublishCaps = { caps: string[]; client_scope: '*' | string[] };

export function canManagePublish(caps: string[]): boolean {
  return caps.includes('content_publish:manage');
}

export function channelLabel(channel: string): string {
  if (channel === 'ig') return 'Instagram';
  if (channel === 'fb_page') return 'Facebook Page';
  return channel;
}

export function listPublishJobs(token: string, query: Record<string, string> = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const qs = params.toString();
  return consoleCall<{ ok: boolean; jobs: PublishJob[] }>(token, `${BASE}/jobs${qs ? `?${qs}` : ''}`);
}

export function loadPublishJob(token: string, id: string, clientId: string) {
  return consoleCall<{ ok: boolean; job: PublishJob }>(
    token,
    `${BASE}/jobs/${encodeURIComponent(id)}?client_id=${encodeURIComponent(clientId)}`,
  );
}

export function loadPublishCaps(token: string) {
  return consoleCall<{ ok: boolean } & PublishCaps>(token, `${BASE}/me`);
}

export function enqueuePublishJob(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/jobs`, { method: 'POST', body: JSON.stringify(body) });
}

export function cancelPublishJob(token: string, id: string, reason = '') {
  return consoleCall(token, `${BASE}/jobs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export function reschedulePublishJob(token: string, id: string, plannedAt: string) {
  return consoleCall(token, `${BASE}/jobs/${encodeURIComponent(id)}/reschedule`, {
    method: 'POST',
    body: JSON.stringify({ planned_at: plannedAt }),
  });
}

export function retryPublishJob(token: string, id: string) {
  return consoleCall(token, `${BASE}/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST', body: JSON.stringify({}) });
}

export function confirmPublishDisclosure(token: string, id: string) {
  return consoleCall(token, `${BASE}/jobs/${encodeURIComponent(id)}/confirm-disclosure`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}
