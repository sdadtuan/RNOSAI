import fs from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A_TOKEN, TENANT_B_TOKEN, login, staffUser, type Persona } from './meta-agent-gd2-c19.helpers';

export { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A_TOKEN, TENANT_B_TOKEN, login };
export type { Persona };

/** Dữ liệu giả hoàn toàn. Không có người thật, token thật hay địa chỉ thật (đuôi .invalid). */
const CLIENT_NAMES: Record<string, string> = { [CLIENT_A1]: 'Khách mẫu A1', [CLIENT_A2]: 'Khách mẫu A2', [CLIENT_B1]: 'Khách mẫu B1' };
const TENANT_OF_CLIENT: Record<string, string> = { [CLIENT_A1]: 'A', [CLIENT_A2]: 'A', [CLIENT_B1]: 'B' };

const PARAMS = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../ptt-crm-api/src/meta-agent/policy-params.generated.json'), 'utf8'),
) as Array<{ key: string; value: unknown }>;
export const param = (key: string) => PARAMS.find((row) => row.key === key)?.value ?? null;
const settings = (keys: string[]) => keys.map((key) => ({ key, value: param(key) }));

/** Cap C21 theo TENANT_ROLE_TEMPLATES (meta-rbac.util.ts). account_manager và media_buyer không có meta_agent_rec:view. */
const CAPS: Record<string, string[]> = {
  admin_tenant: ['meta_agent_rec:view', 'meta_agent:configure', 'meta_agent_memory:read', 'meta_agent_chat:read'],
  approver: ['meta_agent_rec:view', 'meta_agent_memory:read', 'meta_agent_chat:read'],
  media_buyer: ['meta_agent_memory:read', 'meta_agent_chat:read'],
  account_manager: ['meta_agent_memory:read', 'meta_agent_chat:read'],
  client_viewer: [],
};
const ROLE_OF: Record<string, string> = { approver_a1: 'approver' };
const ASSIGNED: Record<string, string[]> = {
  approver: [CLIENT_A1, CLIENT_A2],
  approver_a1: [CLIENT_A1],
  media_buyer: [CLIENT_A1],
  account_manager: [CLIENT_A1],
};
const NEEDS: Record<string, string> = {
  '/trust': 'meta_agent_rec:view',
  '/shadow': 'meta_agent_rec:view',
  '/backtest': 'meta_agent_rec:view',
  '/agent-health': 'meta_agent:configure',
  '/chat': 'meta_agent_chat:read',
  '/memory': 'meta_agent_memory:read',
  '/reports/client': 'meta_agent_rec:view',
  '/dashboard-card': 'meta_agent_rec:view',
};
export const FLAG_CODE: Record<string, string> = {
  '/trust': 'trust_disabled',
  '/shadow': 'shadow_disabled',
  '/backtest': 'backtest_disabled',
  '/agent-health': 'agent_health_disabled',
  '/chat': 'chat_disabled',
  '/memory': 'memory_disabled',
  '/reports/client': 'client_report_disabled',
  '/dashboard-card': 'gd2_dashboard_disabled',
};

const NOW = '2026-12-15T02:00:00Z';

type Data = {
  trust: Array<Record<string, unknown> & { client_id: string }>;
  shadow: Array<Record<string, unknown> & { client_id: string }>;
  backtest: Array<Record<string, unknown> & { client_id: string }>;
  memory: Array<Record<string, unknown> & { client_id: string; kind: string }>;
  recs: Array<{ client_id: string; status: string }>;
  runs: Array<Record<string, unknown>>;
};

function trustRow(id: string, client: string, account: string, extra: Record<string, unknown> = {}) {
  return {
    id, client_id: client, ad_account_id: account, action_type: 'budget', score_date: '2026-12-14',
    acceptance_rate: '0.62', improve_72h_rate: null, rollback_rate: '0.05', shadow_agreement_rate: '0.7',
    n_acceptance: 13, n_improvement: 0, n_rollback: 1, n_decisions: 21, n_shadow: 10, n_shadow_no_action: 2,
    score: null, weak_indicator: true, eligible: false, reason: 'chưa đủ 30 quyết định', cb11_marked: false, cb11_reason: '', ...extra,
  };
}

function tenantA(): Data {
  return {
    trust: [
      trustRow('t1', CLIENT_A1, 'act_000001'),
      trustRow('t2', CLIENT_A2, 'act_000002', { reason: 'liên hệ lead@example.invalid', acceptance_rate: null, n_acceptance: 0 }),
    ],
    shadow: [
      { id: 's1', client_id: CLIENT_A1, object_ref: 'cmp_1', action: 'pause', proposed_at: NOW, matched: true, agreement: true },
      { id: 's2', client_id: CLIENT_A1, object_ref: 'cmp_2', action: 'budget_down', proposed_at: NOW, matched: true, agreement: false },
      { id: 's3', client_id: CLIENT_A2, object_ref: 'ad 0901234567', action: 'pause', proposed_at: NOW, matched: false, agreement: null },
    ],
    backtest: [
      { id: 'b1', client_id: CLIENT_A1, ad_account_id: 'act_000001', rule_or_playbook: 'PB-01', code_version: 'v1', period_start: '2026-11-01T00:00:00Z', period_end: '2026-11-30T00:00:00Z', metrics: { agreement: 0.7, false_positive: null }, passed: null, reason: 'threshold_unset', l2_ready: false, run_at: NOW },
      { id: 'b2', client_id: CLIENT_A2, ad_account_id: 'act_000002', rule_or_playbook: 'PB-02', code_version: 'v1', period_start: null, period_end: null, metrics: {}, passed: null, reason: 'history_short', l2_ready: false, run_at: NOW },
    ],
    memory: [
      { id: 'm1', client_id: CLIENT_A1, kind: 'goal', source: 'human', source_ref: 'brief-2026', version: 2, retention_until: null, created_at: NOW, summary: 'CPL mục tiêu 300.000đ' },
      { id: 'm2', client_id: CLIENT_A1, kind: 'decision', source: 'system', source_ref: 'rec-1', version: 1, retention_until: null, created_at: NOW, summary: 'Đã từ chối tăng ngân sách' },
      { id: 'm3', client_id: CLIENT_A2, kind: 'seasonality_ref', source: 'human', source_ref: 'tet', version: 1, retention_until: null, created_at: NOW, summary: 'Mùa Tết, gọi 0901234567' },
    ],
    recs: [
      { client_id: CLIENT_A1, status: 'accepted_manual' },
      { client_id: CLIENT_A1, status: 'accepted_manual' },
      { client_id: CLIENT_A1, status: 'từ chối' },
      { client_id: CLIENT_A1, status: 'chờ duyệt' },
      { client_id: CLIENT_A2, status: 'chờ duyệt' },
    ],
    runs: [
      { id: 'r1', playbook_code: 'PB-01', status: 'completed', decision: 'NEED_APPROVAL', started_at: NOW, finished_at: NOW, failed: false },
      { id: 'r2', playbook_code: 'PB-02', status: 'failed', decision: null, started_at: NOW, finished_at: null, failed: true },
    ],
  };
}

function tenantB(): Data {
  return {
    trust: [trustRow('bt1', CLIENT_B1, 'act_000099', { score: '0.81', eligible: true, weak_indicator: false, reason: 'Chỉ của tenant B' })],
    shadow: [{ id: 'bs1', client_id: CLIENT_B1, object_ref: 'cmp_tenant_b', action: 'pause', proposed_at: NOW, matched: true, agreement: true }],
    backtest: [{ id: 'bb1', client_id: CLIENT_B1, ad_account_id: 'act_000099', rule_or_playbook: 'PB-09', code_version: 'v2', period_start: null, period_end: null, metrics: {}, passed: true, reason: 'ok', l2_ready: true, run_at: NOW }],
    memory: [{ id: 'bm1', client_id: CLIENT_B1, kind: 'goal', source: 'human', source_ref: 'b', version: 1, retention_until: null, created_at: NOW, summary: 'Chỉ của tenant B' }],
    recs: [{ client_id: CLIENT_B1, status: 'accepted_manual' }],
    runs: [{ id: 'br1', playbook_code: 'PB-09', status: 'running', decision: null, started_at: NOW, finished_at: null, failed: false }],
  };
}

export type C21Options = {
  empty?: boolean;
  /** Đường dẫn (sau /meta-agent) mà GET trả 500 cho tới khi gọi calls.heal(). */
  failFirst?: string[];
  /** Máy chủ trả ok:false *_disabled cho các đường dẫn này. */
  flagOff?: string[];
  /** Số đã dùng chat của người gọi trong tháng, tính theo hạn mức thật (tỷ lệ 0..1). */
  chatRatio?: number;
};

export type C21Calls = {
  requests: Array<{ method: string; path: string; query: string; auth: string; forged: string[]; body: Record<string, unknown> | null }>;
  heal: () => void;
};

const FORGED = ['x-staff-caps', 'x-tenant-id', 'x-meta-tenant', 'x-actor', 'x-caps', 'x-client-id', 'x-kind'];

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const rate = (part: number, whole: number) => ({ value: whole > 0 ? part / whole : null, n: whole });

/** Giả MÁY CHỦ C21: tenant, khách và quyền tính từ token (giống API thật); trình duyệt không gửi quyền nào. */
export async function mockInsightsApi(page: Page, options: C21Options = {}): Promise<C21Calls> {
  const failing = new Set<string>(options.failFirst ?? []);
  const calls: C21Calls = { requests: [], heal: () => failing.clear() };
  const blank: Data = { trust: [], shadow: [], backtest: [], memory: [], recs: [], runs: [] };
  const data: Record<string, Data> = { [TENANT_A_TOKEN]: options.empty ? blank : tenantA(), [TENANT_B_TOKEN]: tenantB() };
  const roleCaps = (param('agents.role_monthly_cap_usd') ?? {}) as Record<string, string>;
  const ratios = { warn: Number(param('llm.cap_warn_ratio')), light: Number(param('llm.cap_light_only_ratio')), stop: Number(param('llm.cap_stop_ratio')) };

  await page.route('**/api/**', (route) => json(route, 200, {}));
  await page.route('**/api/v1/meta-agent/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const rest = url.pathname.replace('/api/v1/meta-agent', '');
    if (!NEEDS[rest]) return route.fallback();
    const bearer = (request.headers().authorization ?? '').replace('Bearer ', '');
    const [tenantToken, persona = 'admin_tenant'] = bearer.split(':');
    const role = ROLE_OF[persona] ?? persona;
    const caps = new Set(CAPS[role] ?? []);
    const wide = persona === 'admin_tenant';
    const tenantKey = tenantToken === TENANT_B_TOKEN ? 'B' : 'A';
    const d = data[tenantToken] ?? data[TENANT_A_TOKEN];
    const body = request.method() === 'POST' ? ((request.postDataJSON?.() ?? null) as Record<string, unknown> | null) : null;
    calls.requests.push({
      method: request.method(),
      path: rest,
      query: url.search,
      auth: bearer,
      forged: FORGED.filter((name) => request.headers()[name] !== undefined),
      body,
    });
    if (failing.has(rest) && request.method() === 'GET') return json(route, 500, { message: 'Internal Server Error' });
    if (options.flagOff?.includes(rest)) return json(route, 200, { ok: false, error: FLAG_CODE[rest] });
    if (!caps.has(NEEDS[rest])) return json(route, 403, { error: 'missing_cap' });

    const inScope = (id: string) => TENANT_OF_CLIENT[id] === tenantKey && (wide || (ASSIGNED[persona] ?? []).includes(id));
    const clientId = url.searchParams.get('client_id') ?? (body?.client_id as string | undefined) ?? '';
    if (clientId && !inScope(clientId)) return json(route, 403, { error: 'client_scope_denied' });
    const pick = <T extends { client_id: string }>(rows: T[]) =>
      rows.filter((row) => inScope(row.client_id) && (!clientId || row.client_id === clientId)).map((row) => ({ ...row, client_name: CLIENT_NAMES[row.client_id] }));
    const clients = Object.keys(CLIENT_NAMES).filter(inScope).map((id) => ({ id, name: CLIENT_NAMES[id] }));
    const access = { scope: wide ? 'tenant' : 'assigned' };
    const effect = (rows: Array<{ status: string }>) => {
      const n = (s: string) => rows.filter((r) => r.status === s).length;
      return { total: rows.length, accepted: n('accepted_manual'), rejected: n('từ chối'), postponed: n('hoãn'), pending: n('chờ duyệt'), expired: n('hết hạn'), acceptance: rate(n('accepted_manual'), n('accepted_manual') + n('từ chối')) };
    };
    const trustSummary = (rows: Array<Record<string, unknown>>) => ({
      rows: rows.length,
      scored: rows.filter((r) => r.score !== null).length,
      eligible: rows.filter((r) => r.eligible).length,
      weak: rows.filter((r) => r.weak_indicator).length,
    });

    if (rest === '/trust') {
      return json(route, 200, {
        ok: true,
        rows: pick(d.trust).map((r) => ({ ...r, reason: String(r.reason).replace(/[\w.+-]+@[\w.-]+/g, '[email]') })),
        thresholds: settings(['trust_score.window_days', 'trust_score.min_decisions', 'trust_score.min_acceptance_rate', 'trust_score.min_improvement_72h_rate', 'trust_score.worsen_tolerance_pct']),
        max_level: param('autonomy.max_level'),
        clients,
        access,
      });
    }
    if (rest === '/shadow') {
      const rows = pick(d.shadow);
      const matched = rows.filter((r) => r.matched).length;
      const agreed = rows.filter((r) => r.agreement === true).length;
      return json(route, 200, {
        ok: true,
        rows: rows.map((r) => ({ ...r, object_ref: String(r.object_ref).replace(/0\d{9}/g, '[số điện thoại]') })),
        summary: { total: rows.length, matched, agreed, days: rows.length ? 1 : 0, agreement: rate(agreed, matched) },
        thresholds: settings(['shadow.match_window_hours', 'shadow.min_days', 'shadow.min_agreement_rate']),
        clients,
        access,
      });
    }
    if (rest === '/backtest') {
      return json(route, 200, {
        ok: true,
        rows: pick(d.backtest),
        thresholds: settings(['backtest.min_history_days', 'backtest.min_agreement_rate', 'backtest.max_false_positive_rate', 'backtest.allow_cap_violations', 'backtest.step_minutes', 'backtest.max_steps']),
        max_level: param('autonomy.max_level'),
        clients,
        access,
      });
    }
    if (rest === '/agent-health') {
      const runs = d.runs.reduce<Record<string, number>>((acc, r) => ({ ...acc, [String(r.status)]: (acc[String(r.status)] ?? 0) + 1 }), {});
      return json(route, 200, {
        ok: true,
        runs: Object.entries(runs).map(([status, n]) => ({ status, n })),
        recent: d.runs,
        roles: options.empty ? [] : [{ role_name: 'Verifier', verdict: 'block', n: tenantKey === 'A' ? 2 : 9 }, { role_name: 'Analyst', verdict: 'ok', n: 14 }],
        verifier: options.empty ? [] : [{ report_kind: 'digest', total: 30, blocked: tenantKey === 'A' ? 2 : 9 }],
        llm: {
          by_role: options.empty ? [] : [{ role_name: 'Analyst', usage_kind: 'background', calls: 12, cost_usd: '1.2500' }, { role_name: 'media_buyer', usage_kind: 'chat', calls: 4, cost_usd: '0.4000' }],
          tenant_month_usd: options.empty ? '0.0000' : '1.6500',
          tenant_month_cap_usd: Number(param('llm.tenant_monthly_cap_usd')),
        },
        access,
      });
    }
    if (rest === '/chat') {
      const capUsd = roleCaps[role] === undefined ? null : Number(roleCaps[role]);
      const ratio = options.chatRatio ?? 0.2;
      const spent = capUsd === null ? 0 : capUsd * ratio;
      const state = capUsd === null ? null : ratio >= ratios.stop ? 'stopped' : ratio >= ratios.light ? 'light_only' : ratio >= ratios.warn ? 'warn' : 'ok';
      if (request.method() === 'POST') {
        if (state === 'stopped') return json(route, 409, { error: 'chat_quota_reached' });
        if (!String(body?.question ?? '').trim()) return json(route, 400, { error: 'question_required' });
        const facts = [{ label: 'Khách bạn được xem', value: clients.length }, { label: 'Mục bộ nhớ khách', value: pick(d.memory).filter((m) => caps.has('meta_agent_rec:view') || m.kind !== 'decision').length }];
        if (caps.has('meta_agent_rec:view')) facts.push({ label: 'Đề xuất đang chờ duyệt', value: pick(d.recs).filter((r) => r.status === 'chờ duyệt').length });
        const answer = ['Trả lời mẫu (mô hình giả, không gọi LLM thật). Chỉ đọc số liệu bạn đã được xem:', ...facts.map((f) => `- ${f.label}: ${f.value}`), 'Chat chỉ đọc: không tạo đề xuất, không đổi cài đặt, không gửi gì lên Meta.'].join('\n');
        return json(route, 201, { ok: true, answer, facts, mode: 'mock', writes: false, saved: false, state });
      }
      return json(route, 200, {
        ok: true,
        quota: [{ role, cap_usd: capUsd, spent_usd: spent.toFixed(8), ratio: capUsd ? ratio : null, state }],
        state,
        thresholds: { warn: ratios.warn, light_only: ratios.light, stop: ratios.stop },
        clients,
        mode: 'mock',
        model_selectable: false,
        writes: false,
        access,
      });
    }
    if (rest === '/memory') {
      const sees = caps.has('meta_agent_rec:view');
      const kind = url.searchParams.get('kind') ?? '';
      if (kind === 'decision' && !sees) return json(route, 400, { error: 'kind_unknown' });
      return json(route, 200, {
        ok: true,
        rows: pick(d.memory)
          .filter((m) => (sees || m.kind !== 'decision') && (!kind || m.kind === kind))
          .map((m) => ({ ...m, summary: String(m.summary).replace(/0\d{9}/g, '[số điện thoại]') })),
        kinds: ['goal', 'banned_term_ref', 'seasonality_ref', 'experiment_ref', 'decision'].filter((k) => sees || k !== 'decision'),
        settings: settings(['memory.retention_days', 'memory.learning_scope', 'memory.cross_tenant_learning']),
        clients,
        access,
      });
    }
    if (rest === '/reports/client') {
      if (!clientId) return json(route, 200, { ok: true, report: null, clients, access });
      const e = effect(pick(d.recs));
      const order = (param('reporting.narrative_sections') as string[]) ?? [];
      const filled = !options.empty && clientId === CLIENT_A1;
      const mask = (text: string) => text.replace(/[\w.+-]+@[\w.-]+/g, '[email]').replace(/0\d{9}/g, '[số điện thoại]');
      const changes = filled
        ? [
            { type: 'budget', object_id: 'cmp_000201', old: 5000000, new: 4600000, reason: mask('CPL 3 ngày cao hơn mục tiêu.'), playbook_code: 'FR-6.1', decision: 'accept', roles: ['approver'], weak_label: null },
            { type: 'PB-02', object_id: 'ads_000208', old: 'active', new: 'pause', reason: mask('chi tiền nhưng chưa có lead, báo lead@example.invalid'), playbook_code: 'PB-02', decision: 'edit_accept', roles: ['admin_tenant'], weak_label: null },
          ]
        : [];
      const next = filled ? [{ type: 'budget', object_id: 'cmp_000203', reason: 'Giảm ngân sách nhóm đang học quá lâu.' }] : [];
      const text: Record<string, string | null> = {
        what_changed: changes.length ? `${changes.length} đề xuất được duyệt và làm thủ công trong kỳ.` : null,
        why: null,
        result: null,
        next_step: next.length ? `${next.length} đề xuất đang chờ duyệt.` : null,
      };
      const metric = (key: string, current: string | number | null, previous: string | number | null, kind: 'money' | 'count') => ({ key, current, previous, kind });
      return json(route, 200, {
        ok: true,
        report: {
          client_id: clientId,
          client_name: CLIENT_NAMES[clientId],
          period: 'week',
          week: { from: '2026-12-07', to: '2026-12-13', previous_from: '2026-11-30', previous_to: '2026-12-06' },
          timezone: param('llm.cap_timezone'),
          brand: filled ? { name: 'Agency Mẫu', color: '#1f6f43' } : { name: null, color: null },
          summary: {
            currency: filled ? 'VND' : null,
            mixed_currency: false,
            rows: filled
              ? [metric('spend', '452300000', '417200000', 'money'), metric('leads', 1197, 1120, 'count'), metric('cpl', '377861.32', '372500', 'money'), metric('cpql', null, null, 'money'), metric('revenue', null, null, 'money')]
              : ['spend', 'leads', 'cpl', 'cpql', 'revenue'].map((key) => metric(key, null, null, key === 'leads' ? 'count' : 'money')),
          },
          changes,
          why: changes.length ? changes.map((c) => c.reason) : null,
          result: { text: null, weak: true },
          next_steps: next,
          verifier: { status: 'not_checked' },
          sections: order.map((key) => ({ key, text: text[key] ?? null })),
          effectiveness: e,
          trust: trustSummary(pick(d.trust)),
          source: 'template',
          sent: false,
        },
        clients,
        access,
      });
    }
    if (rest === '/dashboard-card') {
      const e = effect(pick(d.recs));
      const canLlm = caps.has('meta_agent:configure');
      return json(route, 200, {
        ok: true,
        proposals: { total: e.total, pending: e.pending, acceptance: e.acceptance },
        trust: trustSummary(pick(d.trust)),
        llm_month_usd: canLlm ? (options.empty ? '0.0000' : '1.6500') : null,
        access: { ...access, can_view_llm: canLlm },
      });
    }
    return json(route, 404, { error: 'not_found' });
  });
  return calls;
}

const OUT = path.resolve(__dirname, '../../../docs/qa', process.env.GD2_SHOT_DIR ?? 'gd2-c21');

export function shotPath(name: string, dir?: string): string {
  const out = dir ? path.resolve(__dirname, '../../../docs/qa', dir) : OUT;
  fs.mkdirSync(out, { recursive: true });
  return path.join(out, name);
}

export async function shotBoth(page: Page, name: string, dir?: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: shotPath(`${name}-1440.png`, dir), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  const hide = await page.addStyleTag({ content: '.rs-mobile-tabbar{display:none !important}' });
  await page.screenshot({ path: shotPath(`${name}-390.png`, dir), fullPage: true });
  await hide.evaluate((node) => node.remove());
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Trang CRM có sẵn /meta/facebook-ads với dữ liệu giả đầy đủ, dùng làm mốc khi đặt ảnh cạnh nhau. */
export async function mockCrmHub(page: Page) {
  const body = {
    ok: true,
    summary: { total_spend: 128400000, total_leads: 412, avg_cpl: 311650, meta_clients: 3, unmapped_campaigns: 2, over_target_rows: 1, open_alerts: 1 },
    clients: [
      { id: 'a1c10000-0000-4000-8000-0000000019c1', code: 'KH-A1', name: 'Khách mẫu A1', status: 'active', spend: 56000000, leads_crm: 190, cpl: 294700, campaigns: 6, unmapped_campaigns: 1, over_target_rows: 0, meta_has_token: true, token_status: 'ok' },
      { id: 'a2c20000-0000-4000-8000-0000000019c2', code: 'KH-A2', name: 'Khách mẫu A2', status: 'active', spend: 48400000, leads_crm: 150, cpl: 322700, campaigns: 4, unmapped_campaigns: 1, over_target_rows: 1, meta_has_token: true, token_status: 'ok' },
      { id: 'a3c30000-0000-4000-8000-0000000019c3', code: 'KH-A3', name: 'Khách mẫu A3', status: 'active', spend: 24000000, leads_crm: 72, cpl: 333300, campaigns: 2, unmapped_campaigns: 0, over_target_rows: 0, meta_has_token: true, token_status: 'ok' },
    ],
    alerts: [{ severity: 'warn', message: 'KH-A2: CPL vượt mục tiêu 3 ngày liên tiếp', link: '/meta/facebook-ads', link_label: 'Xem' }],
    date_from: '2026-11-17',
    date_to: '2026-12-16',
    window_days: 30,
    attribution: { attribution_model: 'last_touch_crm', unmapped_spend_pct: 4.2, spend_source: 'meta_api', data_freshness: { through_date: '2026-12-15', synced_at: '2026-12-16T01:00:00Z' } },
  };
  await page.route('**/api/v1/staff/auth/me', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staffUser('admin_tenant')) }),
  );
  await page.route('**/api/v1/facebook-ads/hub', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
  await page.route('**/api/v1/facebook-ads/hub?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
  await page.route('**/api/v1/clients?**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clients: body.clients.map((c) => ({ id: c.id, name: c.name, code: c.code, status: 'active' })) }) }),
  );
}
