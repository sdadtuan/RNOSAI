import fs from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A_TOKEN, TENANT_B_TOKEN, login, type Persona } from './meta-agent-gd2-c19.helpers';

export { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A_TOKEN, TENANT_B_TOKEN, login };
export type { Persona };

/** Dữ liệu giả hoàn toàn. Không có người thật, token thật hay địa chỉ thật (đuôi .invalid). */
const CLIENT_NAMES: Record<string, string> = {
  [CLIENT_A1]: 'Khách mẫu A1',
  [CLIENT_A2]: 'Khách mẫu A2',
  [CLIENT_B1]: 'Khách mẫu B1',
};
const TENANT_OF_CLIENT: Record<string, string> = { [CLIENT_A1]: 'A', [CLIENT_A2]: 'A', [CLIENT_B1]: 'B' };

const PARAMS = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../ptt-crm-api/src/meta-agent/policy-params.generated.json'), 'utf8'),
) as Array<{ key: string; value: unknown; source: string; status: string }>;
export const PARAM_COUNT = PARAMS.length;
export const PARAM_LLM_COUNT = PARAMS.filter((row) => row.key.startsWith('llm.')).length;

/** Quyền theo vai trò: sao chép các cap C20 của TENANT_ROLE_TEMPLATES (meta-rbac.util.ts). Máy chủ giả đọc từ token. */
const CAPS: Record<string, string[]> = {
  admin_tenant: ['meta_agent:configure', 'tenant_users:manage', 'meta_agent_autonomy:manage', 'meta_agent_pin:write', 'meta_agent_settings:view', 'meta_agent_preflight:view', 'meta_agent_audit:view', 'meta_agent_audit:export'],
  approver: ['meta_agent_autonomy:manage', 'meta_agent_pin:write', 'meta_agent_settings:view', 'meta_agent_preflight:view'],
  media_buyer: ['meta_agent_autonomy:lower', 'meta_agent_pin:write', 'meta_agent_settings:view'],
  account_manager: ['meta_agent_preflight:view'],
  client_viewer: [],
};
const ASSIGNED: Record<string, string[]> = {
  approver: [CLIENT_A1, CLIENT_A2],
  approver_a1: [CLIENT_A1],
  media_buyer: [CLIENT_A1],
  account_manager: [CLIENT_A1],
};
type Who = { caps: Set<string>; wide: boolean; clients: string[] };

function whoIs(persona: string): Who {
  const base = persona === 'approver_a1' ? 'approver' : persona;
  return { caps: new Set(CAPS[base] ?? []), wide: persona === 'admin_tenant', clients: ASSIGNED[persona] ?? [] };
}

type Autonomy = { id: string; client_id: string; ad_account_id: string; level: string; created_at: string };
type Playbook = { id: string; client_id: string; playbook_code: string; enabled: boolean; max_level: string };
type Pin = { id: string; client_id: string; object_id: string; until_at: string | null; created_at: string };
type Check = { id: string; client_id: string; object_ref: string; ruleset_version: string | null; verdict: string; results: unknown; checked_at: string };
type Finding = { id: string; code: string; severity: string; object_id: string; evidence: string; unconfigured: boolean; created_at: string };

type TenantData = {
  autonomy: Autonomy[];
  playbooks: Playbook[];
  pins: Pin[];
  checks: Check[];
  config: Array<{ client_id: string; industry: string | null; status: string | null; domain_count: number | null; location_count: number | null }>;
  dictionary: Array<{ client_id: string; severity: string; terms: number }>;
  findings: Finding[];
  assignments: Array<{ role_code: string; display_name: string }>;
};

const NOW = '2026-12-15T02:00:00Z';

function tenantA(): TenantData {
  return {
    autonomy: [
      { id: 'au-1', client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L0', created_at: NOW },
      { id: 'au-2', client_id: CLIENT_A2, ad_account_id: 'act_000002', level: 'L1', created_at: NOW },
    ],
    playbooks: [
      { id: 'pb-1', client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: true, max_level: 'L0' },
      { id: 'pb-2', client_id: CLIENT_A2, playbook_code: 'PB-02', enabled: false, max_level: 'L1' },
    ],
    pins: [
      { id: 'pin-1', client_id: CLIENT_A1, object_id: 'cmp_ghim_1', until_at: null, created_at: NOW },
      { id: 'pin-2', client_id: CLIENT_A2, object_id: 'cmp_ghim_2', until_at: '2099-01-01T00:00:00Z', created_at: NOW },
    ],
    checks: [
      { id: 'ck-1', client_id: CLIENT_A1, object_ref: 'ad_100', ruleset_version: 'v1', verdict: 'PASS', results: [{ rule_id: 'PF-01', verdict: 'PASS' }], checked_at: NOW },
      { id: 'ck-2', client_id: CLIENT_A1, object_ref: 'ad_101', ruleset_version: 'v1', verdict: 'WARN', results: [{ rule_id: 'PF-02', verdict: 'WARN' }, { rule_id: 'PF-03', verdict: 'PASS' }], checked_at: NOW },
      { id: 'ck-3', client_id: CLIENT_A2, object_ref: 'ad_200', ruleset_version: null, verdict: 'BLOCK', results: [{ rule_id: 'PF-04', verdict: 'BLOCK' }], checked_at: NOW },
      { id: 'ck-4', client_id: CLIENT_A2, object_ref: 'lead@example.invalid 0901234567', ruleset_version: 'v1', verdict: 'WARN', results: [], checked_at: NOW },
    ],
    config: [
      { client_id: CLIENT_A1, industry: 'Bất động sản', status: 'approved', domain_count: 2, location_count: 3 },
      { client_id: CLIENT_A2, industry: null, status: 'draft', domain_count: null, location_count: null },
    ],
    dictionary: [
      { client_id: CLIENT_A1, severity: 'block', terms: 12 },
      { client_id: CLIENT_A1, severity: 'warn', terms: 5 },
    ],
    findings: [
      { id: 'fd-1', code: 'AUD-01', severity: 'high', object_id: 'cmp_1', evidence: 'Ngân sách dồn vào một chiến dịch', unconfigured: false, created_at: NOW },
      { id: 'fd-2', code: 'AUD-07', severity: 'medium', object_id: 'cmp_2', evidence: 'chưa cấu hình', unconfigured: true, created_at: NOW },
      { id: 'fd-3', code: 'AUD-09', severity: 'low', object_id: 'cmp_3', evidence: 'Liên hệ lead@example.invalid', unconfigured: false, created_at: NOW },
    ],
    assignments: [
      { role_code: 'admin_tenant', display_name: 'Nhân viên mẫu 1' },
      { role_code: 'media_buyer', display_name: 'Nhân viên mẫu 2' },
    ],
  };
}

function tenantB(): TenantData {
  return {
    autonomy: [{ id: 'bu-1', client_id: CLIENT_B1, ad_account_id: 'act_000099', level: 'L1', created_at: NOW }],
    playbooks: [{ id: 'bp-1', client_id: CLIENT_B1, playbook_code: 'PB-09', enabled: true, max_level: 'L1' }],
    pins: [{ id: 'bpin-1', client_id: CLIENT_B1, object_id: 'cmp_tenant_b', until_at: null, created_at: NOW }],
    checks: [{ id: 'bck-1', client_id: CLIENT_B1, object_ref: 'ad_b1', ruleset_version: 'v1', verdict: 'BLOCK', results: [{ rule_id: 'PF-09', verdict: 'BLOCK' }], checked_at: NOW }],
    config: [{ client_id: CLIENT_B1, industry: 'Giáo dục', status: 'approved', domain_count: 1, location_count: 1 }],
    dictionary: [],
    findings: [{ id: 'bfd-1', code: 'AUD-02', severity: 'critical', object_id: 'cmp_b', evidence: 'Chỉ của tenant B', unconfigured: false, created_at: NOW }],
    assignments: [{ role_code: 'admin_tenant', display_name: 'Nhân viên tenant B' }],
  };
}

export type C20Options = {
  /** Cờ máy chủ: nhật ký audit bật hay không (mặc định bật). */
  auditLog?: boolean;
  llmFlag?: boolean;
  /** Bỏ hết dữ liệu để kiểm tra trạng thái rỗng. */
  empty?: boolean;
  /** Đường dẫn (sau /meta-agent) mà GET trả 500 cho tới khi gọi calls.heal(). */
  failFirst?: string[];
  /** Ghi đè trả lời cho một đường dẫn: [status, body]. */
  override?: Record<string, [number, unknown]>;
  /** Trả ok:false với mã *_disabled cho nhóm này. */
  flagOff?: Array<'settings' | 'preflight' | 'audit'>;
  /** Bảng lượng LLM tháng này (mặc định có số). */
  llmSpend?: boolean;
  /** Trạng thái hạn mức tenant do máy chủ tính (mặc định 'ok'). */
  llmState?: 'ok' | 'warn' | 'light_only' | 'stopped' | null;
};

const param = (key: string) => PARAMS.find((row) => row.key === key)?.value ?? null;
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
/** Số đã dùng hôm nay cho từng trạng thái, tính theo ngưỡng thật trong policy_params (trần ngày của tenant). */
function tenantDaySpend(state: C20Options['llmState']): string {
  const cap = num(param('llm.tenant_daily_cap_usd')) ?? 0;
  const ratio = { ok: 0.2, warn: 0.75, light_only: 0.95, stopped: 1, null: 0.2 }[String(state ?? 'null') as 'ok'];
  return (cap * ratio).toFixed(2);
}

export type C20Calls = {
  requests: Array<{ method: string; path: string; query: string; auth: string; forged: string[]; body: Record<string, unknown> | null }>;
  writes: Array<{ method: string; path: string; body: Record<string, unknown> | null }>;
  /** Hết lỗi 500 của các đường dẫn trong failFirst (dev chạy effect hai lần nên không thể chỉ hỏng một lần). */
  heal: () => void;
};

const FORGED = ['x-staff-caps', 'x-tenant-id', 'x-meta-tenant', 'x-actor', 'x-caps'];

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

/** Giả MÁY CHỦ C20: tenant, khách và quyền đều tính ở đây từ token (giống API thật), trình duyệt không gửi quyền nào. */
export async function mockConsoleApi(page: Page, options: C20Options = {}): Promise<C20Calls> {
  const failing = new Set<string>(options.failFirst ?? []);
  const calls: C20Calls = { requests: [], writes: [], heal: () => failing.clear() };
  const data: Record<string, TenantData> = options.empty
    ? {
        [TENANT_A_TOKEN]: { ...tenantA(), autonomy: [], playbooks: [], pins: [], checks: [], config: [], dictionary: [], findings: [], assignments: [] },
        [TENANT_B_TOKEN]: tenantB(),
      }
    : { [TENANT_A_TOKEN]: tenantA(), [TENANT_B_TOKEN]: tenantB() };
  const auditLog = options.auditLog !== false;
  const llmFlag = options.llmFlag !== false;
  let seq = 100;

  await page.route('**/api/**', (route) => json(route, 200, {}));

  await page.route('**/api/v1/meta-agent/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const rest = url.pathname.replace('/api/v1/meta-agent', '');
    if (rest.startsWith('/recommendations')) return route.fallback();
    const bearer = (request.headers().authorization ?? '').replace('Bearer ', '');
    const [tenantToken, persona = 'admin_tenant'] = bearer.split(':');
    const who = whoIs(persona);
    const tenantKey = tenantToken === TENANT_B_TOKEN ? 'B' : 'A';
    const d = data[tenantToken] ?? data[TENANT_A_TOKEN];
    const body = ['POST', 'PUT', 'DELETE'].includes(request.method()) ? ((request.postDataJSON?.() ?? null) as Record<string, unknown> | null) : null;
    calls.requests.push({
      method: request.method(),
      path: rest,
      query: url.search,
      auth: bearer,
      forged: FORGED.filter((name) => request.headers()[name] !== undefined),
      body,
    });
    if (request.method() !== 'GET') calls.writes.push({ method: request.method(), path: rest, body });

    const override = options.override?.[`${request.method()} ${rest}`];
    if (override) return json(route, override[0], override[1]);
    if (failing.has(rest) && request.method() === 'GET') return json(route, 500, { message: 'Internal Server Error' });

    const group = rest.startsWith('/settings') ? 'settings' : rest.startsWith('/preflight') ? 'preflight' : 'audit';
    const flagCode = { settings: 'settings_disabled', preflight: 'preflight_disabled', audit: 'audit_full_disabled' }[group];
    if (options.flagOff?.includes(group as 'settings')) return json(route, 200, { ok: false, error: flagCode });
    const need = (cap: string) => (who.caps.has(cap) ? null : json(route, 403, { error: 'missing_cap' }));
    const inScope = (clientId: string) => TENANT_OF_CLIENT[clientId] === tenantKey && (who.wide || who.clients.includes(clientId));
    const named = <T extends { client_id: string }>(rows: T[]) =>
      rows.filter((row) => inScope(row.client_id)).map((row) => ({ ...row, client_name: CLIENT_NAMES[row.client_id] ?? null }));
    const clients = () =>
      Object.keys(CLIENT_NAMES)
        .filter((id) => inScope(id))
        .map((id) => ({ id, name: CLIENT_NAMES[id] }));
    const caps = who.caps;
    const access = () => ({
      scope: who.wide ? 'tenant' : 'assigned',
      can_manage_autonomy: caps.has('meta_agent_autonomy:manage'),
      can_lower_autonomy: caps.has('meta_agent_autonomy:lower'),
      can_edit_playbooks: caps.has('meta_agent:configure'),
      can_write_pins: caps.has('meta_agent_pin:write'),
      can_view_roles: caps.has('tenant_users:manage'),
      can_view_llm: caps.has('meta_agent:configure'),
      audit_log_enabled: auditLog,
      max_level: 'L1',
    });
    const list = (rows: unknown[]) => json(route, 200, { ok: true, rows, clients: clients(), access: access() });
    const clientOk = (id: unknown) => typeof id === 'string' && inScope(id);

    // ---- settings ----
    if (group === 'settings') {
      const denied = need(rest === '/settings/roles' ? 'tenant_users:manage' : rest === '/settings/llm' ? 'meta_agent:configure' : 'meta_agent_settings:view');
      if (denied) return denied;
      if (request.method() === 'GET') {
        if (rest === '/settings') return json(route, 200, { ok: true, access: access(), llm_flag_enabled: llmFlag });
        if (rest === '/settings/autonomy') return list(named(d.autonomy));
        if (rest === '/settings/playbooks') return list(named(d.playbooks));
        if (rest === '/settings/pins') return list(named(d.pins));
        if (rest === '/settings/params') {
          const seeLlm = caps.has('meta_agent:configure');
          return json(route, 200, { ok: true, rows: PARAMS.filter((row) => seeLlm || !row.key.startsWith('llm.')), access: access() });
        }
        if (rest === '/settings/roles') {
          const templates = Object.entries(CAPS).map(([role_code, c]) => ({ role_code, caps: c }));
          return json(route, 200, { ok: true, assignments: d.assignments, templates, access: access() });
        }
        if (rest === '/settings/llm') {
          if (!llmFlag) return json(route, 200, { ok: false, error: 'llm_disabled' });
          const spend = options.llmSpend !== false && !options.empty;
          return json(route, 200, {
            ok: true,
            month_total_usd: spend ? '4.2500' : '0.0000',
            by_role: spend ? [{ role_name: 'analyst', usage_kind: 'rec', calls: 12, cost_usd: '4.2500', tokens: 34000 }] : [],
            caps: PARAMS.filter((row) => /^llm\.(daily|monthly|tenant_daily|tenant_monthly|task)_cap_usd$|^llm\.cap_.*_ratio$/.test(row.key)).map((row) => ({ key: row.key, value: row.value, status: row.status })),
            thresholds:
              options.llmState === null
                ? { warn: null, light_only: null, stop: null }
                : { warn: num(param('llm.cap_warn_ratio')), light_only: num(param('llm.cap_light_only_ratio')), stop: num(param('llm.cap_stop_ratio')) },
            tenant: [
              { key: 'tenant_day', spent_usd: tenantDaySpend(options.llmState ?? 'ok'), cap_usd: num(param('llm.tenant_daily_cap_usd')), ratio: Number(tenantDaySpend(options.llmState ?? 'ok')) / (num(param('llm.tenant_daily_cap_usd')) ?? 1), state: options.llmState === undefined ? 'ok' : options.llmState },
              { key: 'tenant_month', spent_usd: spend ? '4.2500' : '0', cap_usd: num(param('llm.tenant_monthly_cap_usd')), ratio: spend ? 4.25 / (num(param('llm.tenant_monthly_cap_usd')) ?? 1) : 0, state: options.llmState === null ? null : 'ok' },
            ],
            state: options.llmState === undefined ? 'ok' : options.llmState,
            role_quotas: Object.entries((param('agents.role_monthly_cap_usd') ?? {}) as Record<string, string>).map(([role, cap]) => ({
              role,
              cap_usd: Number(cap),
              top_user_usd: role === 'media_buyer' && spend ? '18.00' : '0',
              users: role === 'media_buyer' && spend ? 2 : 0,
              ratio: role === 'media_buyer' && spend ? 18 / Number(cap) : 0,
              state: options.llmState === null ? null : role === 'media_buyer' && spend ? 'warn' : 'ok',
            })),
            model_selectable: false,
            access: access(),
          });
        }
      }
      if (!auditLog && request.method() !== 'GET') return json(route, 409, { error: 'audit_log_disabled' });
      if (request.method() === 'POST' && rest === '/settings/autonomy') {
        if (!caps.has('meta_agent_autonomy:manage') && !caps.has('meta_agent_autonomy:lower')) return json(route, 403, { error: 'missing_cap' });
        if (!clientOk(body?.client_id)) return json(route, 403, { error: 'client_scope_denied' });
        if (!['L0', 'L1'].includes(String(body?.level))) return json(route, 400, { error: 'level_not_allowed' });
        const row = d.autonomy.find((item) => item.client_id === body?.client_id && item.ad_account_id === body?.ad_account_id);
        const before = row?.level ?? 'L0';
        if (!caps.has('meta_agent_autonomy:manage') && String(body?.level) >= before) return json(route, 403, { error: 'lower_only' });
        if (before === body?.level) return json(route, 409, { error: 'level_unchanged' });
        if (row) row.level = String(body?.level);
        else d.autonomy.push({ id: `au-${seq++}`, client_id: String(body?.client_id), ad_account_id: String(body?.ad_account_id), level: String(body?.level), created_at: NOW });
        return json(route, 201, { ok: true, level: body?.level, previous_level: before });
      }
      if (request.method() === 'PUT' && rest === '/settings/playbooks') {
        if (!caps.has('meta_agent:configure')) return json(route, 403, { error: 'missing_cap' });
        if (!clientOk(body?.client_id)) return json(route, 403, { error: 'client_scope_denied' });
        const code = String(body?.playbook_code ?? '').toUpperCase();
        const row = d.playbooks.find((item) => item.client_id === body?.client_id && item.playbook_code === code);
        if (row) {
          row.enabled = body?.enabled === true;
          row.max_level = String(body?.max_level);
        } else d.playbooks.push({ id: `pb-${seq++}`, client_id: String(body?.client_id), playbook_code: code, enabled: body?.enabled === true, max_level: String(body?.max_level) });
        return json(route, 200, { ok: true, playbook_code: code });
      }
      if (request.method() === 'POST' && rest === '/settings/pins') {
        if (!caps.has('meta_agent_pin:write')) return json(route, 403, { error: 'missing_cap' });
        if (!clientOk(body?.client_id)) return json(route, 403, { error: 'client_scope_denied' });
        d.pins.push({ id: `pin-${seq++}`, client_id: String(body?.client_id), object_id: String(body?.object_id), until_at: (body?.until_at as string | null) ?? null, created_at: NOW });
        return json(route, 201, { ok: true });
      }
      const del = rest.match(/^\/settings\/pins\/([^/]+)$/);
      if (request.method() === 'DELETE' && del) {
        if (!caps.has('meta_agent_pin:write')) return json(route, 403, { error: 'missing_cap' });
        const row = d.pins.find((item) => item.id === del[1]);
        if (!row || !inScope(row.client_id)) return json(route, 404, { error: 'not_found' });
        d.pins = d.pins.filter((item) => item.id !== del[1]);
        return json(route, 200, { ok: true });
      }
    }

    // ---- preflight ----
    if (group === 'preflight' && request.method() === 'GET') {
      const denied = need('meta_agent_preflight:view');
      if (denied) return denied;
      const clientId = url.searchParams.get('client_id');
      const verdict = url.searchParams.get('verdict');
      if (clientId && !inScope(clientId)) return json(route, 403, { error: 'client_scope_denied' });
      let checks = named(d.checks);
      const summary: Record<string, number> = {};
      for (const row of checks.filter((item) => !clientId || item.client_id === clientId)) summary[row.verdict] = (summary[row.verdict] ?? 0) + 1;
      if (clientId) checks = checks.filter((item) => item.client_id === clientId);
      if (verdict) checks = checks.filter((item) => item.verdict === verdict);
      return json(route, 200, {
        ok: true,
        checks,
        summary,
        config: named(d.config).filter((item) => !clientId || item.client_id === clientId),
        dictionary: d.dictionary.filter((item) => inScope(item.client_id)),
        clients: clients(),
        access: { scope: who.wide ? 'tenant' : 'assigned' },
      });
    }

    // ---- audit full ----
    if (group === 'audit' && request.method() === 'GET') {
      if (rest === '/audit-full/pdf') {
        const denied = need('meta_agent_audit:export');
        if (denied) return denied;
        if (!who.wide) return json(route, 403, { error: 'audit_scope_tenant_only' });
        return route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="meta-audit.pdf"' }, body: PDF_BYTES });
      }
      const denied = need('meta_agent_audit:view');
      if (denied) return denied;
      if (!who.wide) return json(route, 403, { error: 'audit_scope_tenant_only' });
      const severity = url.searchParams.get('severity');
      const mask = (text: string) => text.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]');
      const findings = d.findings.filter((item) => !severity || item.severity === severity).map((item) => ({ ...item, evidence: mask(item.evidence) }));
      return json(route, 200, {
        ok: true,
        findings,
        health: options.empty ? null : { score: '72.5', by_group: {}, rank_label: 'Khá', created_at: NOW },
        truncated: false,
        access: { scope: 'tenant', can_export: caps.has('meta_agent_audit:export') && auditLog, audit_log_enabled: auditLog },
      });
    }
    return json(route, 404, { error: 'not_found' });
  });
  return calls;
}

const OUT = path.resolve(__dirname, '../../../docs/qa/gd2-c20');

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
  const hide = await page.addStyleTag({ content: '.rs-mobile-tabbar{display:none !important}' });
  await page.screenshot({ path: shotPath(`${name}-390.png`), fullPage: true });
  await hide.evaluate((node) => node.remove());
  await page.setViewportSize({ width: 1440, height: 900 });
}
