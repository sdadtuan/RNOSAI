/** Content Agent E5 client. The browser sends only the Bearer token. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-assets';

export type AssetRow = {
  id: string;
  aspect_ratio: string | null;
  mime: string;
  origin: string;
  selected: boolean;
  provenance?: { adapter?: string | null; model_or_workflow?: string | null; prompt_hash?: string | null };
};

export function assetErrorText(code: string): string {
  if (code === 'asset_cap_unset') return 'Chưa đặt trần chi phí ngày và tháng. Sinh AI đang tắt.';
  if (code === 'asset_cap_reached') return 'Đã chạm trần chi phí. Sinh AI đã dừng.';
  if (code === 'provider_route_missing' || code === 'provider_config_incomplete') return 'Chưa cấu hình nhà cung cấp cho loại việc này.';
  if (code === 'source_too_small') return 'Ảnh nguồn nhỏ hơn tỷ lệ cắt. Chỉ phóng to trong giới hạn đã cấu hình.';
  if (code === 'declaration_invalid') return 'Khai báo nhập ảnh phải là lựa chọn thật, không phải chữ.';
  if (code === 'talent_release_required') return 'Ảnh có người thật cần xác nhận quyền hình ảnh.';
  return code;
}

export function importPayload(input: {
  origin: 'real' | 'designer';
  hasRealPerson: boolean;
  realEstate: boolean;
  designer3d: boolean;
  talentRelease: string;
}): Record<string, unknown> {
  return {
    origin: input.origin,
    has_real_person: input.hasRealPerson,
    real_estate_project: input.realEstate,
    designer_3d: input.designer3d,
    talent_release: input.talentRelease,
  };
}

export function panelVariantOptions(item: { variants?: Array<{ id: string; variant_key: string }> }): Array<{ id: string; label: string }> {
  return (item.variants ?? []).map((variant) => ({ id: variant.id, label: variant.variant_key }));
}

export function checklistReady(answers: Record<string, boolean | null>): boolean {
  return ['hands_face_ok', 'text_ok', 'logo_ok', 'figures_ok', 'identifiable_real_person'].every(
    (key) => answers[key] === true || answers[key] === false,
  );
}

export function placementWarning(channel: string | null, ratio: string | null): string {
  if (channel === 'ig' && ratio === '9:16') return 'Ảnh 9:16 không đăng được vào IG feed.';
  return '';
}

export function createAssetJob(token: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; job: { id: string; status: string; error_code?: string | null } }>(token, `${BASE}/jobs`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function getAssetJob(token: string, jobId: string, clientId: string) {
  return consoleCall<{ ok: boolean; job: { id: string; status: string; error_code?: string | null } }>(
    token,
    `${BASE}/jobs/${jobId}?client_id=${encodeURIComponent(clientId)}`,
  );
}

export function importAsset(token: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; asset: AssetRow }>(token, `${BASE}/import`, { method: 'POST', body: JSON.stringify(body) });
}

export function listAssets(token: string, itemId: string, clientId: string) {
  return consoleCall<{ ok: boolean; rows: AssetRow[] }>(token, `${BASE}/items/${itemId}?client_id=${encodeURIComponent(clientId)}`);
}

export function cropAsset(token: string, assetId: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; asset: AssetRow }>(token, `${BASE}/${assetId}/crop`, { method: 'POST', body: JSON.stringify(body) });
}

export function selectAsset(token: string, assetId: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; asset: { id: string; selected: boolean } }>(token, `${BASE}/${assetId}/select`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function reviewAsset(token: string, assetId: string, body: Record<string, unknown>) {
  return consoleCall<{ ok: boolean; review: { passed: boolean } }>(token, `${BASE}/${assetId}/review`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function previewAsset(token: string, assetId: string, clientId: string) {
  return consoleCall<{ ok: boolean; preview: { mime: string; file_b64: string } }>(
    token,
    `${BASE}/${assetId}/preview?client_id=${encodeURIComponent(clientId)}`,
  );
}

export function signedAssetUrl(token: string, assetId: string, clientId: string) {
  return consoleCall<{ ok: boolean; download: string }>(token, `${BASE}/${assetId}/signed-url`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}
