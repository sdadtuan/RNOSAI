/** Content Agent E3: API client for the Sinh nội dung screen. The browser sends only the Bearer token. */
import { ConsoleApiError, consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-generation';

export type ClaimReason = { code: string; message: string; raw?: string };
export type DraftItem = {
  id: string;
  status: string;
  format?: string;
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
  variants?: Array<{ id: string; variant_key: string; variant_variable?: string | null; caption?: string | null }>;
};

export function createBrief(token: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/briefs`, { method: 'POST', body: JSON.stringify(body) });
}

export function listDrafts(token: string, clientId: string) {
  return consoleCall<{ ok: boolean; rows: DraftItem[] }>(token, `${BASE}/items?client_id=${encodeURIComponent(clientId)}`);
}

export function getDraft(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${itemId}?client_id=${encodeURIComponent(clientId)}`);
}

export const VARIANT_VARIABLES = [
  { value: 'hook', label: 'Câu mở đầu' },
  { value: 'cta', label: 'CTA' },
  { value: 'image', label: 'Hình ảnh' },
  { value: 'offer', label: 'Ưu đãi' },
] as const;

export type GenerationTarget = { kind: 'caption' | 'reels' } | { kind: 'variants'; variable: string };

export function draftTarget(item: DraftItem): GenerationTarget {
  return { kind: item.format === 'reel' ? 'reels' : 'caption' };
}

export function hasGenerated(item: DraftItem, target: GenerationTarget): boolean {
  if (target.kind === 'variants') return (item.variants ?? []).some((v) => v.variant_variable === target.variable);
  return Boolean(target.kind === 'reels' ? item.script : item.caption);
}

export type GenerationOutcome =
  | { status: 'cancelled' }
  | { status: 'generated' | 'recovered' | 'pending'; item: DraftItem; message: string };

/**
 * One paid generation. Asks before regenerating. When the server says the result exists, or Nest stopped waiting,
 * the item is read again and shown; the generation itself is never retried here.
 */
export async function runGeneration(
  token: string,
  item: DraftItem,
  clientId: string,
  target: GenerationTarget,
  confirm: (question: string) => boolean,
): Promise<GenerationOutcome> {
  const variant = target.kind === 'variants';
  const regenerate = hasGenerated(item, target);
  if (regenerate) {
    const effect = variant ? 'Một biến thể mới sẽ được thêm.' : 'Nội dung hiện tại sẽ bị thay thế.';
    if (!confirm(`Sinh lại nội dung? ${effect} Lượt sinh này sẽ tính thêm chi phí.`)) return { status: 'cancelled' };
  }
  try {
    const reply = await consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${item.id}/${target.kind}`, {
      method: 'POST',
      body: JSON.stringify({
        client_id: clientId,
        ...(target.kind === 'variants' ? { variant_variable: target.variable } : {}),
        ...(regenerate ? { regenerate: true } : {}),
      }),
    });
    return { status: 'generated', item: reply.item, message: variant ? 'Đã sinh biến thể.' : 'Đã sinh nháp.' };
  } catch (caught) {
    if (!(caught instanceof ConsoleApiError)) throw caught;
    if (caught.code === 'generation_in_progress') throw new Error('Nội dung này đang được sinh. Vui lòng chờ rồi tải lại.');
    if (caught.code === 'generation_busy') throw new Error('Hệ thống đang bận sinh nội dung khác. Vui lòng thử lại sau.');
    const exists = caught.code === 'already_generated';
    const lost = caught.status === 502 && caught.code === 'gd3_unavailable';
    if (!exists && !lost) throw caught;
    const fresh = (await getDraft(token, item.id, clientId)).item;
    if (exists) {
      const at = typeof caught.body.generated_at === 'string' ? new Date(caught.body.generated_at) : null;
      const when = at && !Number.isNaN(at.getTime()) ? ` lúc ${at.toLocaleString('vi-VN')}` : '';
      return { status: 'recovered', item: fresh, message: `Nội dung đã được sinh${when}. Đang hiển thị kết quả đã lưu.` };
    }
    if (!hasGenerated(fresh, target)) {
      return { status: 'pending', item: fresh, message: 'Chưa nhận được kết quả. Máy chủ có thể vẫn đang sinh, hãy tải lại sau ít phút.' };
    }
    return {
      status: 'recovered',
      item: fresh,
      message: regenerate
        ? 'Máy chủ phản hồi chậm. Đang hiển thị bản đã lưu mới nhất, có thể vẫn là bản cũ. Hãy tải lại sau ít phút.'
        : 'Máy chủ phản hồi chậm nhưng kết quả đã được lưu.',
    };
  }
}

export function verifyDraft(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: DraftItem }>(token, `${BASE}/items/${itemId}/verify`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export type ComplianceRule = { code: string; verdict: string; reason: string };
export type ComplianceVariant = {
  variant_id: string;
  verdict: 'PASS' | 'NEEDS_EDIT' | 'BLOCK' | null;
  stale: boolean;
  schedule_allowed: boolean;
  ai_disclosure_required: boolean;
};
export type ComplianceView = {
  verdict: 'PASS' | 'NEEDS_EDIT' | 'BLOCK' | null;
  results: { rules?: ComplianceRule[] } | null;
  ai_disclosure_required: boolean;
  schedule_allowed: boolean;
  stale: boolean;
  variants?: ComplianceVariant[];
};

export function runCompliance(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: ComplianceView }>(token, `/content-compliance/items/${itemId}/check`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export function latestCompliance(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; item: ComplianceView }>(
    token,
    `/content-compliance/items/${itemId}?client_id=${encodeURIComponent(clientId)}`,
  );
}

export function complianceScheduleText(view: ComplianceView | undefined): string {
  if (!view || view.stale) return 'Kết quả Compliance đã cũ, cần chạy lại.';
  return view.schedule_allowed ? 'Được lên lịch nội dung.' : 'Không được lên lịch nội dung.';
}

export function verdictLabel(verdict: string | null | undefined): string {
  if (verdict === 'PASS') return 'Đạt';
  if (verdict === 'NEEDS_EDIT') return 'Cần sửa';
  if (verdict === 'BLOCK') return 'Chặn';
  return 'Chưa kiểm';
}
