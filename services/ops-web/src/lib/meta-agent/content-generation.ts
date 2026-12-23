/** Content Agent E3: API client for the Sinh nội dung screen. The browser sends only the Bearer token. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-generation';

export type ClaimReason = { code: string; message: string; raw?: string };
export type DraftItem = {
  id: string;
  status: string;
  caption: string | null;
  script: string | null;
  cta: string | null;
  hashtags: string[] | null;
  claims_used: Array<{ kb_claim_id: string } | string>;
  claim_verdict: 'PASS' | 'NEEDS_EDIT' | 'BLOCK' | null;
  claim_check: { verdict?: string; reasons?: ClaimReason[] } | null;
  channel: string | null;
  calendar_id: string | null;
  brief: { text?: string } | null;
};

export function createBrief(token: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/briefs`, { method: 'POST', body: JSON.stringify(body) });
}

export function listDrafts(token: string, clientId: string) {
  return consoleCall<{ ok: boolean; rows: DraftItem[] }>(token, `${BASE}/items?client_id=${encodeURIComponent(clientId)}`);
}

export function generateCaption(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${itemId}/caption`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export function generateReels(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${itemId}/reels`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export function verifyDraft(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${itemId}/verify`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export type ComplianceRule = { code: string; verdict: string; reason: string };
export type ComplianceView = {
  verdict: 'PASS' | 'NEEDS_EDIT' | 'BLOCK' | null;
  results: { rules?: ComplianceRule[] } | null;
  ai_disclosure_required: boolean;
  schedule_allowed: boolean;
  stale: boolean;
};

export function runCompliance(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: ComplianceView }>(token, `/content-compliance/items/${itemId}/check`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export function verdictLabel(verdict: string | null | undefined): string {
  if (verdict === 'PASS') return 'Đạt';
  if (verdict === 'NEEDS_EDIT') return 'Cần sửa';
  if (verdict === 'BLOCK') return 'Chặn';
  return 'Chưa kiểm';
}
