/** Content Agent E6: API client for the Duyệt nội dung screen. The browser sends only the Bearer token. */
import { META_API_BASE } from '@/lib/meta/api';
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
  snapshot?: {
    caption?: string | null;
    script?: string | null;
    hashtags?: string[];
    cta?: string | null;
    channel?: string | null;
    format?: string | null;
    planned_at?: string | null;
    assets?: Array<{ id: string; mime?: string; sha256?: string }>;
    ai_disclosure_required?: boolean;
    illustration_note?: string | null;
  };
  compliance?: { verdict?: string | null; results?: unknown } | null;
  crisis_active?: boolean;
  history?: Array<{ event_type: string; created_at: string; actor_id?: string | null }>;
};

export type ApprovalCaps = { caps: string[]; client_scope: '*' | string[] };

export type ExportPackage = {
  caption?: string | null;
  hashtags?: string[];
  cta?: string | null;
  script?: string | null;
  channel?: string | null;
  planned_at?: string | null;
  assets?: Array<{ id: string; download?: string | null }>;
  ai_disclosure?: string | null;
  illustration_note?: string | null;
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
  return consoleCall<{ ok: boolean; package: ExportPackage }>(
    token,
    `${BASE}/${id}/export`,
    { method: 'POST', body: JSON.stringify({ client_id: clientId }) },
  );
}

export function loadApprovalCaps(token: string) {
  return consoleCall<{ ok: boolean; caps: string[]; client_scope: '*' | string[] }>(token, `${BASE}/me`);
}

export function approvalAssetUrl(id: string, assetId: string, clientId: string) {
  return `${BASE}/${id}/assets/${assetId}?client_id=${encodeURIComponent(clientId)}`;
}

export function packageText(pack: ExportPackage): string {
  const lines = [
    pack.caption ?? '',
    (pack.hashtags ?? []).join(' '),
    pack.cta ?? '',
    pack.script ?? '',
    pack.channel ?? '',
    pack.planned_at ?? '',
    ...(pack.assets ?? []).map((asset) => asset.download || asset.id),
  ];
  if (pack.ai_disclosure) lines.push(pack.ai_disclosure);
  if (pack.illustration_note) lines.push(pack.illustration_note);
  return lines.join('\n');
}

export function postApproval(token: string, path: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}${path}`, { method: 'POST', body: JSON.stringify(body) });
}

export function loadCalendar(token: string) {
  return consoleCall<{
    ok: boolean;
    calendar: {
      configured: boolean;
      message?: string;
      timezone?: string;
      weekly_hours?: Record<string, string[][]>;
      confirmed_years?: number[];
      holidays?: Array<{ date: string; label: string }>;
    };
  }>(token, `${BASE}/calendar`);
}

export function listDelegations(token: string, clientId?: string) {
  const qs = clientId ? `?client_id=${encodeURIComponent(clientId)}` : '';
  return consoleCall<{ ok: boolean; rows: Array<{ id: string; client_id: string; status: string; valid_to: string }> }>(
    token,
    `${BASE}/delegations${qs}`,
  );
}

export function listTemplates(token: string, clientId?: string) {
  const qs = clientId ? `?client_id=${encodeURIComponent(clientId)}` : '';
  return consoleCall<{ ok: boolean; rows: Array<{ id: string; client_id: string; caption: string | null }> }>(
    token,
    `${BASE}/templates${qs}`,
  );
}

export function loadCrisis(token: string, clientId: string) {
  return consoleCall<{
    ok: boolean;
    crisis_active: boolean;
    exported: Array<{ approval_id: string; content_item_id: string; exported_at: string }>;
  }>(token, `${BASE}/crisis?client_id=${encodeURIComponent(clientId)}`);
}

export async function loadApprovalAsset(token: string, id: string, assetId: string, clientId: string): Promise<string> {
  const res = await fetch(
    `${META_API_BASE}/api/v1/meta-agent/content-approvals/${id}/assets/${assetId}?client_id=${encodeURIComponent(clientId)}`,
    { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' },
  );
  if (!res.ok) throw new Error('asset_unavailable');
  return URL.createObjectURL(await res.blob());
}

export async function downloadApprovalAsset(token: string, downloadPath: string): Promise<void> {
  const res = await fetch(`${META_API_BASE}${downloadPath}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('asset_unavailable');
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = 'asset';
  link.click();
  URL.revokeObjectURL(url);
}

export function rejectReasonReady(reason: string): boolean {
  return reason.trim().length > 0;
}

const DECIDE_CAPS = [
  'content:approve_ca1',
  'content:approve_ca2_editor',
  'content:approve_ca2_am',
  'content:approve_ca3',
];

export function canDecideApproval(caps: string[]): boolean {
  return DECIDE_CAPS.some((cap) => caps.includes(cap));
}

export function canExportApproval(caps: string[]): boolean {
  return caps.includes('content_calendar:manage');
}

export function complianceRuleCodes(results: unknown): string[] {
  if (!Array.isArray(results)) return [];
  return results.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const code = (row as { code?: unknown }).code;
    const verdict = (row as { verdict?: unknown }).verdict;
    if (typeof code !== 'string' || !code) return [];
    return [typeof verdict === 'string' && verdict ? `${code}:${verdict}` : code];
  });
}
