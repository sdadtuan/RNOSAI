/** Content Agent E6: API client for the Duyệt nội dung screen. The browser sends only the Bearer token. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-approvals';

export type ApprovalCycle = {
  id: string;
  client_id: string;
  content_item_id: string;
  variant_id: string | null;
  level: string;
  state: string;
  fingerprint: string | null;
  stage_due_at: string | null;
  total_due_at: string | null;
  sla_used_pct?: number | null;
  expedited?: boolean;
  level_reasons?: string[];
  shadow?: { would_auto: boolean; checks: Record<string, { pass: boolean; reason: string | null }> } | null;
  history?: Array<{ event_type: string; created_at: string }>;
  snapshot?: { caption?: string | null };
};

export function listApprovals(token: string, query: { client_id?: string; level?: string } = {}) {
  const params = new URLSearchParams();
  if (query.client_id) params.set('client_id', query.client_id);
  if (query.level) params.set('level', query.level);
  const qs = params.toString();
  return consoleCall<{ ok: boolean; rows: ApprovalCycle[] }>(token, `${BASE}${qs ? `?${qs}` : ''}`);
}

export function approvalDetail(token: string, id: string, clientId: string) {
  return consoleCall<{ ok: boolean; cycle: ApprovalCycle }>(token, `${BASE}/${id}?client_id=${encodeURIComponent(clientId)}`);
}

export function submitApproval(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/submit`, { method: 'POST', body: JSON.stringify(body) });
}

export function decideApproval(token: string, id: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/${id}/decide`, { method: 'POST', body: JSON.stringify(body) });
}

export function exportApproval(token: string, id: string, clientId: string) {
  return consoleCall<{ ok: boolean; package: { caption?: string; assets?: Array<{ id: string }> } }>(
    token,
    `${BASE}/${id}/export`,
    { method: 'POST', body: JSON.stringify({ client_id: clientId }) },
  );
}

export function loadCalendar(token: string) {
  return consoleCall<{ ok: boolean; calendar: { configured: boolean; message?: string } }>(token, `${BASE}/calendar`);
}

export function rejectReasonReady(reason: string): boolean {
  return reason.trim().length > 0;
}
