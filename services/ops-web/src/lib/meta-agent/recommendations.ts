/**
 * Đề xuất của Meta Ads Agent (GĐ2 C19). Chỉ đọc và ghi phản hồi.
 * Không có hàm nào ở đây ghi lên Meta. "Chấp nhận" chỉ tạo việc làm tay (Q-N2).
 */
import { META_API_BASE } from '@/lib/meta/api';

export const NOT_SET = 'Chưa chốt';

export type RecommendationStatus = 'chờ duyệt' | 'hết hạn' | 'accepted_manual' | 'từ chối' | 'hoãn';
export type RecommendationPolicy = { decision: string; explanation: string } | null;

export type RecommendationRow = {
  id: string;
  client_id: string;
  ad_account_id: string;
  type: string;
  object_id: string;
  action: { old?: unknown; new?: unknown; children?: unknown[] } | null;
  reason: string;
  expected_impact: { low?: unknown; high?: unknown } | null;
  confidence: string | null;
  risk_level: string | null;
  playbook_code: string;
  status: string;
  expires_at: string | null;
  created_at: string | null;
  weak_label: string | null;
  policy: RecommendationPolicy;
};

export type KpiRow = { decision: string; n: number };
export type Decision = 'accept' | 'edit_accept' | 'reject' | 'postpone';

export type LoadFailure = 'flag_off' | 'forbidden' | 'tenant' | 'error';

export class RecommendationsApiError extends Error {
  constructor(
    readonly kind: LoadFailure,
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = 'RecommendationsApiError';
  }
}

const BASE = '/api/v1/meta-agent/recommendations';

type Envelope = { ok?: boolean; error?: string; message?: string; rows?: unknown };

async function call(token: string, caps: string, path: string, init: RequestInit = {}): Promise<Envelope> {
  const res = await fetch(`${META_API_BASE}${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-staff-caps': caps,
      ...(init.headers ?? {}),
    },
  });
  let body: Envelope = {};
  try {
    body = (await res.json()) as Envelope;
  } catch {
    body = {};
  }
  if (!res.ok) {
    const code = String(body.error ?? body.message ?? `http_${res.status}`);
    throw new RecommendationsApiError(res.status === 403 ? 'forbidden' : 'error', code, res.status);
  }
  if (body.ok === false) {
    const code = String(body.error ?? 'error');
    const kind: LoadFailure =
      code === 'recommendations_disabled' ? 'flag_off' : code === 'tenant_scope_denied' ? 'tenant' : 'error';
    throw new RecommendationsApiError(kind, code, res.status);
  }
  return body;
}

export async function fetchRecommendations(
  token: string,
  caps: string,
  clientId?: string,
): Promise<RecommendationRow[]> {
  const qs = clientId ? `?client_id=${encodeURIComponent(clientId)}` : '';
  const body = await call(token, caps, qs);
  return Array.isArray(body.rows) ? (body.rows as RecommendationRow[]) : [];
}

export async function fetchRecommendationKpi(token: string, caps: string): Promise<KpiRow[]> {
  const body = await call(token, caps, '/kpi');
  return Array.isArray(body.rows) ? (body.rows as KpiRow[]) : [];
}

export async function sendFeedback(
  token: string,
  caps: string,
  id: string,
  payload: { decision: Decision; reason_code?: string; comment?: string; decided_by: string },
): Promise<{ status: string }> {
  const body = (await call(token, caps, `/${encodeURIComponent(id)}/feedback`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })) as Envelope & { status?: string };
  return { status: String(body.status ?? '') };
}

/* ---------- Hiển thị ---------- */

export type Tone = 'ok' | 'warn' | 'error' | 'info' | 'muted' | 'iris' | 'dark';
export type Labelled = { label: string; tone: Tone };

const STATUS_VIEW: Record<string, Labelled> = {
  'chờ duyệt': { label: 'Chờ duyệt', tone: 'info' },
  accepted_manual: { label: 'Đã chấp nhận (làm tay)', tone: 'ok' },
  'từ chối': { label: 'Từ chối', tone: 'error' },
  hoãn: { label: 'Hoãn', tone: 'warn' },
  'hết hạn': { label: 'Hết hạn', tone: 'dark' },
};

export function statusView(status: string | null | undefined): Labelled {
  const key = String(status ?? '').trim();
  return STATUS_VIEW[key] ?? { label: key || NOT_SET, tone: 'muted' };
}

export function riskView(risk: string | null | undefined): Labelled {
  const key = String(risk ?? '').trim();
  if (!key || key === 'chua_cau_hinh') return { label: NOT_SET, tone: 'muted' };
  return { label: key, tone: key === 'R2' ? 'info' : 'error' };
}

export function confidenceView(confidence: string | null | undefined): Labelled {
  const key = String(confidence ?? '').trim();
  if (key === 'cao') return { label: 'Cao', tone: 'ok' };
  if (key === 'trung bình') return { label: 'Trung bình', tone: 'info' };
  if (key === 'thấp') return { label: 'Thấp', tone: 'muted' };
  return { label: NOT_SET, tone: 'muted' };
}

/** Quyết định sống không bao giờ là ALLOW_AUTO. Nếu API trả giá trị đó, màn hình chỉ ghi "Cần duyệt". */
export function policyView(policy: RecommendationPolicy | undefined): Labelled {
  const decision = String(policy?.decision ?? '').trim();
  if (!decision) return { label: 'Chưa đánh giá policy', tone: 'muted' };
  if (decision === 'DENY') return { label: 'Bị chặn (DENY)', tone: 'error' };
  if (decision === 'REQUIRE_APPROVAL' || decision === 'ALLOW_AUTO') return { label: 'Cần duyệt', tone: 'info' };
  return { label: decision, tone: 'muted' };
}

const vi = new Intl.NumberFormat('vi-VN');

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  return null;
}

/** "5.000.000 → 4.600.000 ₫ (−8%)". Thiếu số thì "Chưa chốt", không bịa số. */
export function actionSummary(action: RecommendationRow['action']): string {
  const from = asNumber(action?.old);
  const to = asNumber(action?.new);
  if (from === null || to === null) return NOT_SET;
  const head = `${vi.format(from)} → ${vi.format(to)} ₫`;
  if (from === 0) return head;
  const pct = ((to - from) / Math.abs(from)) * 100;
  const sign = pct > 0 ? '+' : pct < 0 ? '−' : '';
  return `${head} (${sign}${vi.format(Math.round(Math.abs(pct) * 10) / 10)}%)`;
}

export function impactSummary(impact: RecommendationRow['expected_impact']): string {
  const low = asNumber(impact?.low);
  const high = asNumber(impact?.high);
  if (low === null || high === null) return NOT_SET;
  return `${vi.format(low)} – ${vi.format(high)}`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return NOT_SET;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return NOT_SET;
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function shortId(id: string): string {
  return id.replace(/-/g, '').slice(0, 8) || NOT_SET;
}

/** Che email và số điện thoại nếu lý do do agent sinh ra có lẫn vào. */
export function maskPii(text: string | null | undefined): string {
  return String(text ?? '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/(?<![\d.])(?:\+?84|0)(?:[\s.-]?\d){8,10}(?![\d])/g, '[số điện thoại]');
}

export function isExpired(row: Pick<RecommendationRow, 'expires_at'>, now: Date = new Date()): boolean {
  if (!row.expires_at) return false;
  const at = new Date(row.expires_at).getTime();
  return !Number.isNaN(at) && at <= now.getTime();
}

/** Đề xuất còn "chờ duyệt" nhưng đã quá hạn thì hiển thị là "hết hạn", không cho quyết định. */
export function effectiveStatus(
  row: Pick<RecommendationRow, 'status' | 'expires_at'>,
  now: Date = new Date(),
): string {
  return row.status === 'chờ duyệt' && isExpired(row, now) ? 'hết hạn' : row.status;
}

export function isPending(row: Pick<RecommendationRow, 'status'>): boolean {
  return row.status === 'chờ duyệt';
}

/** Nút quyết định chỉ hiện khi có quyền, đề xuất còn chờ duyệt và chưa hết hạn. */
export function canDecideRow(
  row: Pick<RecommendationRow, 'status' | 'expires_at'>,
  permitted: boolean,
  now: Date = new Date(),
): boolean {
  return permitted && isPending(row) && !isExpired(row, now);
}

export function restrictToClients(rows: RecommendationRow[], clientIds: readonly string[] | undefined): RecommendationRow[] {
  if (!clientIds || clientIds.length === 0) return rows;
  const allowed = new Set(clientIds);
  return rows.filter((row) => allowed.has(row.client_id));
}

export type StatusFilter = 'all' | RecommendationStatus;

export function filterByStatus(
  rows: RecommendationRow[],
  filter: StatusFilter,
  now: Date = new Date(),
): RecommendationRow[] {
  return filter === 'all' ? rows : rows.filter((row) => effectiveStatus(row, now) === filter);
}

export function countByStatus(rows: RecommendationRow[], now: Date = new Date()): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const key = effectiveStatus(row, now);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** Tỷ lệ chấp nhận trên mọi phản hồi đã ghi. Chưa có phản hồi nào thì null, không phải 0. */
export function acceptanceRate(kpi: KpiRow[]): { pct: number | null; decided: number } {
  const total = kpi.reduce((sum, row) => sum + Number(row.n || 0), 0);
  if (total === 0) return { pct: null, decided: 0 };
  const accepted = kpi
    .filter((row) => row.decision === 'accept' || row.decision === 'edit_accept')
    .reduce((sum, row) => sum + Number(row.n || 0), 0);
  return { pct: Math.round((accepted / total) * 100), decided: total };
}

export function failureMessage(error: unknown): { kind: LoadFailure; text: string } {
  if (error instanceof RecommendationsApiError) {
    if (error.kind === 'flag_off') return { kind: 'flag_off', text: 'Tính năng chưa bật.' };
    if (error.kind === 'forbidden') return { kind: 'forbidden', text: 'Bạn không có quyền xem đề xuất.' };
    if (error.kind === 'tenant') return { kind: 'tenant', text: 'Phiên làm việc chưa gắn tenant. Đăng nhập lại.' };
    return { kind: 'error', text: `Không tải được đề xuất (${error.code}).` };
  }
  return { kind: 'error', text: 'Không tải được đề xuất. Kiểm tra kết nối rồi thử lại.' };
}

export function feedbackErrorText(error: unknown): string {
  if (error instanceof RecommendationsApiError) {
    if (error.code === 'reason_required') return 'Cần nhập lý do từ chối.';
    if (error.code === 'missing_cap') return 'Bạn không có quyền quyết định đề xuất.';
    if (error.code === 'tenant_scope_denied') return 'Đề xuất không còn chờ duyệt hoặc không thuộc tenant của bạn.';
    if (error.code === 'decision_unknown') return 'Quyết định không hợp lệ.';
    return `Không lưu được quyết định (${error.code}).`;
  }
  return 'Không lưu được quyết định. Thử lại.';
}
