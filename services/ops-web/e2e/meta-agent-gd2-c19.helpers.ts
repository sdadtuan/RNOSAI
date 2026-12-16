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

function rec(n: number, patch: Partial<MockRow>): MockRow {
  const id = `${(0xe1000000 + n).toString(16)}-0000-4000-8000-000000000019`;
  return {
    id,
    client_id: CLIENT_A1,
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
  return [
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
  ];
}

export function tenantBRows(): MockRow[] {
  return [rec(51, { client_id: CLIENT_B1, ad_account_id: 'act_000099', object_id: 'cmp_tenant_b', action: { old: 700000, new: 770000, children: [] } })];
}

export type Persona = 'admin_tenant' | 'approver' | 'media_buyer' | 'account_manager' | 'client_viewer' | 'view_only';

const CAPS: Record<Persona, Array<[string, string]>> = {
  admin_tenant: [['crm_facebook_ads', 'view'], ['meta_agent_rec', 'view'], ['meta_agent_rec', 'decide']],
  approver: [['crm_facebook_ads', 'view'], ['meta_agent_rec', 'view'], ['meta_agent_rec', 'decide']],
  // Mẫu vai trò spec 1.4: media_buyer và account_manager không có meta_agent_rec:view.
  media_buyer: [['crm_facebook_ads', 'view']],
  account_manager: [['crm_facebook_ads', 'view']],
  client_viewer: [],
  view_only: [['crm_facebook_ads', 'view'], ['meta_agent_rec', 'view']],
};

export function staffUser(persona: Persona, extra: Record<string, unknown> = {}) {
  return {
    id: `staff-${persona}`,
    email: '',
    display_name: `Nhân viên ${persona}`,
    position_id: 1,
    position_code: persona,
    tenant: 'tenant-a',
    caps: CAPS[persona].map(([section, action]) => ({ section, action })),
    ...extra,
  };
}

export async function login(page: Page, persona: Persona, token = TENANT_A_TOKEN, extra: Record<string, unknown> = {}) {
  await page.context().addCookies([{ name: 'ptt_ops_auth', value: '1', domain: '127.0.0.1', path: '/' }]);
  await page.addInitScript(
    ({ user, access }) => {
      localStorage.setItem('ptt_ops_user', JSON.stringify(user));
      localStorage.setItem('ptt_ops_access_token', access);
    },
    { user: staffUser(persona, extra), access: token },
  );
}

export type Calls = {
  lists: Array<{ url: string; auth: string; caps: string }>;
  feedback: Array<{ id: string; body: Record<string, unknown> }>;
};

export type MockOptions = {
  rowsByToken?: Record<string, MockRow[]>;
  /** Trả cả dòng của khách khác để chứng minh giao diện tự lọc. */
  leakAllClients?: boolean;
  listStatus?: number;
  listBody?: unknown;
  failFirstList?: boolean;
};

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/** Giả API đề xuất. Ghi nhận mọi lời gọi để test kiểm tra header, query và body. */
export async function mockRecommendationApi(page: Page, options: MockOptions = {}): Promise<Calls> {
  const calls: Calls = { lists: [], feedback: [] };
  const state: Record<string, MockRow[]> = {};
  const base = options.rowsByToken ?? { [TENANT_A_TOKEN]: tenantARows(), [TENANT_B_TOKEN]: tenantBRows() };
  for (const key of Object.keys(base)) state[key] = base[key].map((row) => ({ ...row }));
  let failed = false;

  // Mọi API khác trả rỗng để khung CRM dựng xong mà không gọi mạng thật.
  await page.route('**/api/**', (route) => json(route, 200, {}));

  await page.route('**/api/v1/meta-agent/recommendations**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const token = (request.headers().authorization ?? '').replace('Bearer ', '');
    const caps = request.headers()['x-staff-caps'] ?? '';
    const rows = state[token] ?? [];
    const rest = url.pathname.replace('/api/v1/meta-agent/recommendations', '');
    if (request.method() === 'GET' && rest === '/kpi') {
      const counts: Record<string, number> = {};
      const decisions: Record<string, string> = { accepted_manual: 'accept', 'từ chối': 'reject', hoãn: 'postpone' };
      for (const row of rows) {
        const decision = decisions[row.status];
        if (decision) counts[decision] = (counts[decision] ?? 0) + 1;
      }
      return json(route, 200, { ok: true, rows: Object.entries(counts).map(([decision, n]) => ({ decision, n })) });
    }
    if (request.method() === 'GET' && rest === '') {
      calls.lists.push({ url: request.url(), auth: token, caps });
      if (options.failFirstList && !failed) {
        failed = true;
        return json(route, 500, { message: 'Internal Server Error' });
      }
      if (options.listStatus) return json(route, options.listStatus, options.listBody ?? {});
      if (options.listBody) return json(route, 200, options.listBody);
      const clientId = url.searchParams.get('client_id');
      const visible = clientId && !options.leakAllClients ? rows.filter((row) => row.client_id === clientId) : rows;
      return json(route, 200, { ok: true, rows: visible });
    }
    const match = rest.match(/^\/([^/]+)\/feedback$/);
    if (request.method() === 'POST' && match) {
      const body = request.postDataJSON() as Record<string, unknown>;
      calls.feedback.push({ id: match[1], body });
      if (body.decision === 'reject' && !String(body.reason_code ?? '').trim()) {
        return json(route, 200, { ok: false, error: 'reason_required' });
      }
      const row = rows.find((item) => item.id === match[1] && item.status === 'chờ duyệt');
      if (!row) return json(route, 403, { error: 'tenant_scope_denied' });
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
  await page.screenshot({ path: shotPath(`${name}-390.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
}
