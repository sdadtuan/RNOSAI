import fs from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';

/** Dữ liệu giả. Không có người thật, không có token thật. Địa chỉ dùng đuôi .invalid. */
export const TENANT_A_TOKEN = 'mock-token-tenant-a';
export const TENANT_B_TOKEN = 'mock-token-tenant-b';
export const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000019c1';
export const CLIENT_A2 = 'a2c20000-0000-4000-8000-0000000019c2';
export const CLIENT_B1 = 'b1d10000-0000-4000-8000-0000000019d1';
const FUTURE = '2099-01-01T00:00:00Z';
const PAST = '2020-01-01T00:00:00Z';

export type MockRow = {
  id: string;
  client_id: string;
  client_name: string | null;
  ad_account_id: string;
  type: string;
  object_id: string;
  action: Record<string, unknown> | null;
  reason: string;
  expected_impact: Record<string, unknown> | null;
  confidence: string | null;
  risk_level: string | null;
  playbook_code: string;
  status: string;
  expires_at: string | null;
  created_at: string;
  weak_label: string | null;
  policy: { decision: string; explanation: string } | null;
};

const CLIENT_NAMES: Record<string, string> = {
  [CLIENT_A1]: 'Khách mẫu A1',
  [CLIENT_A2]: 'Khách mẫu A2',
  [CLIENT_B1]: 'Khách mẫu B1',
};

function rec(n: number, patch: Partial<MockRow>): MockRow {
  const id = `${(0xe1000000 + n).toString(16)}-0000-4000-8000-000000000019`;
  return {
    id,
    client_id: CLIENT_A1,
    client_name: null,
    ad_account_id: 'act_000001',
    type: 'budget',
    object_id: `cmp_${n}`,
    action: { old: 5000000, new: 4600000, children: [] },
    reason: 'CPL 3 ngày cao hơn mục tiêu',
    expected_impact: { low: null, high: null },
    confidence: 'thấp',
    risk_level: 'chua_cau_hinh',
    playbook_code: 'FR-6.1',
    status: 'chờ duyệt',
    expires_at: FUTURE,
    created_at: '2026-12-15T02:00:00Z',
    weak_label: 'chỉ báo yếu',
    policy: null,
    ...patch,
  };
}

export function tenantARows(): MockRow[] {
  return withNames([
    rec(1, {}),
    rec(2, {
      client_id: CLIENT_A2,
      ad_account_id: 'act_000002',
      action: { old: 3000000, new: 3450000, children: [] },
      risk_level: 'R3',
      confidence: 'trung bình',
      weak_label: null,
      policy: { decision: 'REQUIRE_APPROVAL', explanation: 'Cần người duyệt ở mức L1' },
    }),
    rec(3, { policy: { decision: 'DENY', explanation: 'Ad set đang học' }, action: { old: 1000000, new: 1090000, children: [] } }),
    rec(4, { status: 'accepted_manual', action: { old: 2000000, new: 1900000, children: [] } }),
    rec(5, { status: 'từ chối', action: null }),
    rec(6, { status: 'hoãn' }),
    rec(7, { expires_at: PAST }),
    rec(8, { reason: 'Khách liên hệ lead@example.invalid số 0901234567', action: { old: 800000, new: 880000, children: [] } }),
  ]);
}

function withNames(rows: MockRow[]): MockRow[] {
  return rows.map((row) => ({ ...row, client_name: CLIENT_NAMES[row.client_id] ?? null }));
}

export function tenantBRows(): MockRow[] {
  return withNames([
    rec(51, { client_id: CLIENT_B1, ad_account_id: 'act_000099', object_id: 'cmp_tenant_b', action: { old: 700000, new: 770000, children: [] } }),
  ]);
}

/**
 * Vai trò của người đăng nhập. Trình duyệt chỉ biết quyền vào nhóm CRM (`crm_facebook_ads:view`).
 * Quyền đề xuất, tenant và khách được phân công do MÁY CHỦ quyết định: ở đây `mockRecommendationApi`
 * đóng vai máy chủ, đọc vai trò từ token (không từ header nào do trình duyệt gửi).
 */
export type Persona =
  | 'admin_tenant'
  | 'approver'
  | 'approver_a1'
  | 'media_buyer'
  | 'account_manager'
  | 'client_viewer'
  | 'view_only';

type ServerPrincipal = { view: boolean; decide: boolean; clients: 'all' | string[] };

/** Giống TENANT_ROLE_TEMPLATES ở API: chỉ admin_tenant và approver có meta_agent_rec:view/decide. */
const SERVER_PRINCIPAL: Record<Persona, ServerPrincipal> = {
  admin_tenant: { view: true, decide: true, clients: 'all' },
  approver: { view: true, decide: true, clients: [CLIENT_A1, CLIENT_A2] },
  approver_a1: { view: true, decide: true, clients: [CLIENT_A1] },
  view_only: { view: true, decide: false, clients: 'all' },
  media_buyer: { view: false, decide: false, clients: [CLIENT_A1] },
  account_manager: { view: false, decide: false, clients: [CLIENT_A1] },
  client_viewer: { view: false, decide: false, clients: [] },
};

export function staffUser(persona: Persona, extra: Record<string, unknown> = {}) {
  const hubAccess = persona !== 'client_viewer';
  return {
    id: `staff-${persona}`,
    email: '',
    display_name: `Nhân viên ${persona}`,
    position_id: 1,
    position_code: persona,
    tenant: 'tenant-a',
    caps: hubAccess ? [{ section: 'crm_facebook_ads', action: 'view' }] : [],
    ...extra,
  };
}

export async function login(page: Page, persona: Persona, tenantToken = TENANT_A_TOKEN, extra: Record<string, unknown> = {}) {
  await page.context().addCookies([{ name: 'ptt_ops_auth', value: '1', domain: '127.0.0.1', path: '/' }]);
  const access = `${tenantToken}:${persona}`;
  await page.addInitScript(
    ({ user, token }) => {
      localStorage.setItem('ptt_ops_user', JSON.stringify(user));
      localStorage.setItem('ptt_ops_access_token', token);
    },
    { user: staffUser(persona, extra), token: access },
  );
}

export type Calls = {
  /** Mỗi lời gọi GET danh sách. `forgedHeaders` liệt kê header quyền mà trình duyệt không được gửi. */
  lists: Array<{ url: string; auth: string; forgedHeaders: string[] }>;
  feedback: Array<{ id: string; body: Record<string, unknown>; forgedHeaders: string[] }>;
};

export type MockOptions = {
  rowsByToken?: Record<string, MockRow[]>;
  /** Máy chủ giả luôn báo can_decide = true, kể cả với dòng DENY, để chứng minh giao diện cũng ẩn nút. */
  forceCanDecide?: boolean;
  listStatus?: number;
  listBody?: unknown;
  failFirstList?: boolean;
};

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/** Giả MÁY CHỦ API đề xuất: phạm vi tenant, khách, quyền và can_decide đều tính ở đây, giống API thật. */
export async function mockRecommendationApi(page: Page, options: MockOptions = {}): Promise<Calls> {
  const calls: Calls = { lists: [], feedback: [] };
  const state: Record<string, MockRow[]> = {};
  const base = options.rowsByToken ?? { [TENANT_A_TOKEN]: tenantARows(), [TENANT_B_TOKEN]: tenantBRows() };
  for (const key of Object.keys(base)) state[key] = base[key].map((row) => ({ ...row }));
  let failed = false;
  const FORGED = ['x-staff-caps', 'x-tenant-id', 'x-meta-tenant'];

  // Mọi API khác trả rỗng để khung CRM dựng xong mà không gọi mạng thật.
  await page.route('**/api/**', (route) => json(route, 200, {}));

  await page.route('**/api/v1/meta-agent/recommendations**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const bearer = (request.headers().authorization ?? '').replace('Bearer ', '');
    const [tenantToken, personaName = 'admin_tenant'] = bearer.split(':');
    const who = SERVER_PRINCIPAL[personaName as Persona] ?? SERVER_PRINCIPAL.client_viewer;
    const forgedHeaders = FORGED.filter((name) => request.headers()[name] !== undefined);
    const rows = state[tenantToken] ?? [];
    const inScope = (row: MockRow) => who.clients === 'all' || who.clients.includes(row.client_id);
    const rest = url.pathname.replace('/api/v1/meta-agent/recommendations', '');
    const canDecideRow = (row: MockRow) =>
      options.forceCanDecide
        ? who.decide
        : who.decide && row.status === 'chờ duyệt' && new Date(row.expires_at ?? 0).getTime() > Date.now();

    if (request.method() === 'GET' && rest === '/kpi') {
      if (!who.view) return json(route, 403, { error: 'missing_cap' });
      const counts: Record<string, number> = {};
      const decisions: Record<string, string> = { accepted_manual: 'accept', 'từ chối': 'reject', hoãn: 'postpone' };
      for (const row of rows.filter(inScope)) {
        const decision = decisions[row.status];
        if (decision) counts[decision] = (counts[decision] ?? 0) + 1;
      }
      return json(route, 200, { ok: true, rows: Object.entries(counts).map(([decision, n]) => ({ decision, n })) });
    }
    if (request.method() === 'GET' && rest === '') {
      calls.lists.push({ url: request.url(), auth: bearer, forgedHeaders });
      if (options.failFirstList && !failed) {
        failed = true;
        return json(route, 500, { message: 'Internal Server Error' });
      }
      if (options.listStatus) return json(route, options.listStatus, options.listBody ?? {});
      if (options.listBody) return json(route, 200, options.listBody);
      if (!who.view) return json(route, 403, { error: 'missing_cap' });
      const wanted = url.searchParams.get('client_id');
      if (wanted && !(who.clients === 'all' || who.clients.includes(wanted))) {
        return json(route, 403, { error: 'client_scope_denied' });
      }
      const visible = rows.filter(inScope).map((row) => ({ ...row, can_decide: canDecideRow(row) }));
      return json(route, 200, {
        ok: true,
        rows: visible,
        access: { can_decide: who.decide, scope: who.clients === 'all' ? 'tenant' : 'assigned' },
      });
    }
    const match = rest.match(/^\/([^/]+)\/feedback$/);
    if (request.method() === 'POST' && match) {
      const body = request.postDataJSON() as Record<string, unknown>;
      calls.feedback.push({ id: match[1], body, forgedHeaders });
      if (!who.decide) return json(route, 403, { error: 'missing_cap' });
      if (body.decision === 'reject' && !String(body.reason_code ?? '').trim()) {
        return json(route, 200, { ok: false, error: 'reason_required' });
      }
      const row = rows.find((item) => item.id === match[1]);
      if (!row || !inScope(row)) return json(route, 404, { error: 'not_found' });
      if (row.status !== 'chờ duyệt') return json(route, 409, { error: 'not_pending' });
      if (new Date(row.expires_at ?? 0).getTime() <= Date.now()) return json(route, 409, { error: 'recommendation_expired' });
      if (row.policy?.decision === 'DENY' && body.decision !== 'reject') return json(route, 409, { error: 'rejected_by_policy' });
      row.status = body.decision === 'reject' ? 'từ chối' : body.decision === 'postpone' ? 'hoãn' : 'accepted_manual';
      return json(route, 201, { ok: true, status: row.status });
    }
    return json(route, 404, { error: 'not_found' });
  });
  return calls;
}

const OUT = path.resolve(__dirname, '../../../docs/qa/gd2-c19');

export function shotPath(name: string): string {
  fs.mkdirSync(OUT, { recursive: true });
  return path.join(OUT, name);
}

export async function shotBoth(page: Page, name: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: shotPath(`${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  // Thanh tab dưới (fixed) che hàng bảng khi chụp cả trang: ẩn tạm lúc chụp, trả lại sau đó.
  const hide = await page.addStyleTag({ content: '.rs-mobile-tabbar{display:none !important}' });
  await page.screenshot({ path: shotPath(`${name}-390.png`), fullPage: true });
  await hide.evaluate((node) => node.remove());
  await page.setViewportSize({ width: 1440, height: 900 });
}
