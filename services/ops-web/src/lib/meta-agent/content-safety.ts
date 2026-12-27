/** Content Agent E9: API client for K6, CB-12 and R3 on Lịch đăng. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-safety';

export type KillSwitchRow = {
  id: string | null;
  level: string;
  scope_id: string | null;
  reason?: string | null;
  activated_at?: string | null;
};

export type KillAction = {
  id: string;
  job_id: string;
  target_id: string;
  category: string;
  kill_level: string;
  error_code: string | null;
};

export type KillReport = {
  groups: {
    stopped_internal: KillAction[];
    cancelled_on_meta: KillAction[];
    cancel_failed: KillAction[];
    published_during_kill: KillAction[];
  };
  limits: string[];
};

export type BreakerRow = {
  id: string;
  target_id: string;
  state: string;
  reason: string | null;
  client_id: string | null;
};

export type PostRequest = {
  id: string;
  job_id: string;
  action: string;
  status: string;
  reason: string;
  requested_by: string;
};

export type SafetyCaps = { caps: string[]; client_scope: '*' | string[]; safety_enabled?: boolean };

export function canViewKill(caps: string[]): boolean {
  return caps.includes('content_kill:view') || caps.includes('content_kill:activate');
}

export function canDeactivateKill(caps: string[]): boolean {
  return caps.includes('content_kill:deactivate');
}

export function canResetBreaker(caps: string[]): boolean {
  return caps.includes('content_breaker:reset');
}

export function canRequestPost(caps: string[]): boolean {
  return caps.includes('content_post:request');
}

export function canTakedown(caps: string[]): boolean {
  return caps.includes('content:takedown');
}

export function loadSafetyCaps(token: string) {
  return consoleCall<{ ok: boolean } & SafetyCaps>(token, `${BASE}/me`);
}

export function listKillSwitches(token: string) {
  return consoleCall<{ ok: boolean; switches: KillSwitchRow[] }>(token, `${BASE}/kill-switches`);
}

export function activateKill(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/kill-switches/activate`, { method: 'POST', body: JSON.stringify(body) });
}

export function deactivateKill(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/kill-switches/deactivate`, { method: 'POST', body: JSON.stringify(body) });
}

export function loadKillReport(token: string) {
  return consoleCall<{ ok: boolean } & KillReport>(token, `${BASE}/kill-switches/report`);
}

export function listBreakers(token: string) {
  return consoleCall<{ ok: boolean; breakers: BreakerRow[] }>(token, `${BASE}/breakers`);
}

export function resetBreaker(token: string, targetId: string, reason: string) {
  return consoleCall(token, `${BASE}/breakers/reset`, {
    method: 'POST',
    body: JSON.stringify({ target_id: targetId, reason }),
  });
}

export function listPostRequests(token: string) {
  return consoleCall<{ ok: boolean; requests: PostRequest[] }>(token, `${BASE}/post-requests`);
}

export function createPostRequest(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/post-requests`, { method: 'POST', body: JSON.stringify(body) });
}

export function decidePostRequest(token: string, id: string, action: 'approve' | 'reject') {
  return consoleCall(token, `${BASE}/post-requests/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}
