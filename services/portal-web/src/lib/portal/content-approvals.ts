/** Portal Content Agent E6. Flag default off. The browser never sends client_id. */
import { API_BASE } from '@/lib/api';
import { portalRuntimeContent } from './feature-flags-runtime';

export type PortalApproval = {
  id: string;
  state: string;
  fingerprint: string | null;
  variant_id: string | null;
  caption?: string | null;
  script?: string | null;
  hashtags?: string[];
  cta?: string | null;
  channel?: string | null;
  planned_at?: string | null;
  expedited?: boolean;
  total_due_at?: string | null;
  responsibilities?: string[];
  ai_disclosure_required?: boolean;
  illustration_note?: string | null;
  assets?: Array<{ id: string; mime?: string }>;
};

export function portalContentEnabled(env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): boolean {
  const raw = env.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED;
  const fallback = ['1', 'true', 'yes', 'on'].includes((raw ?? '0').trim().toLowerCase());
  if (env !== (process.env as Record<string, string | undefined>)) return fallback;
  return portalRuntimeContent(raw, fallback);
}

export function rejectReasonReady(reason: string): boolean {
  return reason.trim().length > 0;
}

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    cache: 'no-store',
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(String(body.error ?? `http_${res.status}`));
  return body;
}

export function listPortalApprovals(token: string) {
  return call<{ ok: boolean; rows: PortalApproval[] }>(token, '/api/v1/portal/meta/content-approvals');
}

export function portalApprovalDetail(token: string, id: string) {
  return call<{ ok: boolean; cycle: PortalApproval }>(token, `/api/v1/portal/meta/content-approvals/${id}`);
}

export function decidePortalApproval(token: string, id: string, body: { decision: string; cycle_id: string; fingerprint: string | null; reason?: string }) {
  return call(token, `/api/v1/portal/meta/content-approvals/${id}/decide`, { method: 'POST', body: JSON.stringify(body) });
}

export async function portalApprovalAsset(token: string, id: string, assetId: string): Promise<string> {
  const res = await fetch(`${API_BASE}/api/v1/portal/meta/content-approvals/${id}/assets/${assetId}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('asset_unavailable');
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
