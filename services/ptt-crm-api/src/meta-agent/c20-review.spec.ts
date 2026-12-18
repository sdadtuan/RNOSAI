import { BadRequestException, ConflictException } from '@nestjs/common';
import { AuditFullService } from './audit-full.service';
import { C20_CAPS, MetaConsoleBase } from './meta-console.base';
import type { MetaPrincipal } from './meta-principal.service';
import {
  checkFeedbackText,
  FEEDBACK_COMMENT_MAX_KEY,
  FEEDBACK_REASON_CODES_KEY,
  feedbackRules,
  RecommendationsService,
} from './recommendations.service';
import { bareAdAccountId, capState, maxAutonomyLevel, type Param, SettingsService, worstState, writableMaxLevel } from './settings.service';
import { CLIENT_A1, REC_ID, TENANT_A, USER_A, VIEW_DECIDE, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

/** Follow-ups of the C20 review: fail-closed autonomy, ownership checks, export audit, feedback rules. */
const FLAGS = [
  'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED',
  'PTT_META_AGENT_AUDIT_FULL_ENABLED',
  'PTT_META_AGENT_AUDIT_LOG_ENABLED',
  'PTT_META_AGENT_TENANT_RLS_ENABLED',
  'PTT_META_AGENT_RECOMMENDATIONS_ENABLED',
] as const;

const ALL = Object.values(C20_CAPS);
const admin = (extra: Partial<MetaPrincipal> = {}) =>
  principal({ roles: ['admin_tenant'], tenantWide: true, clientIds: [], caps: new Set(ALL), ...extra });
const staff = staffJwt(USER_A);
const param = (key: string, value: unknown): Param => ({ key, value, source: 'test', status: 'test' });

function build(who: MetaPrincipal, handler: Handler = () => undefined) {
  const { pool, calls } = fakePool(handler);
  const base = new MetaConsoleBase({ databaseUrl: 'postgres://127.0.0.1/unused' } as never, { resolve: jest.fn(async () => who) } as never);
  (base as unknown as { pool: unknown }).pool = pool;
  return { settings: new SettingsService(base), audit: new AuditFullService(base), calls };
}

describe('C20 review follow-ups', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    for (const name of FLAGS) process.env[name] = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
  });
  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  describe('autonomy.max_level fails closed', () => {
    it('a missing or unknown value is "not decided" (null) and only L0 may be written', () => {
      expect(maxAutonomyLevel([])).toBeNull();
      expect(maxAutonomyLevel([param('autonomy.max_level', null)])).toBeNull();
      expect(maxAutonomyLevel([param('autonomy.max_level', 'L2')])).toBeNull();
      expect(writableMaxLevel([])).toBe('L0');
      expect(maxAutonomyLevel([param('autonomy.max_level', 'L1')])).toBe('L1');
      expect(maxAutonomyLevel([param('autonomy.max_level', 'L0')])).toBe('L0');
    });

    it('with no max_level the API refuses L1 for autonomy and playbooks before any SQL, and reports null', async () => {
      const { settings, calls } = build(admin(), (text) => (text.includes('FROM clients') ? { rows: [] } : undefined));
      settings.params = settings.params.filter((row) => row.key !== 'autonomy.max_level');
      await expect(settings.setAutonomy(staff, { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).rejects.toMatchObject({
        response: { error: 'level_not_allowed' },
      });
      await expect(
        settings.setPlaybook(staff, { client_id: CLIENT_A1, playbook_code: 'PB-02', enabled: true, max_level: 'L1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(calls).toEqual([]);
      const overview = (await settings.overview(staff)) as { access: { max_level: string | null } };
      expect(overview.access.max_level).toBeNull();
    });

    it('with no max_level, lowering to L0 still works (the safe direction)', async () => {
      const { settings } = build(admin(), (text) => {
        if (text.includes('SELECT 1 FROM clients') || text.includes('FROM client_channel_accounts')) return { rows: [{ '?column?': 1 }] };
        return text.includes('FROM meta_autonomy_settings') ? { rows: [{ level: 'L1' }] } : undefined;
      });
      settings.params = [];
      await expect(settings.setAutonomy(staff, { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L0' })).resolves.toMatchObject({
        ok: true,
        level: 'L0',
      });
    });
  });

  describe('ad account and object ownership', () => {
    it('an ad account not linked to the client in this tenant is 403 and nothing is inserted', async () => {
      const { settings, calls } = build(admin(), (text) => (text.includes('SELECT 1 FROM clients') ? { rows: [{ '?column?': 1 }] } : undefined));
      await expect(settings.setAutonomy(staff, { client_id: CLIENT_A1, ad_account_id: 'act_999', level: 'L1' })).rejects.toMatchObject({
        status: 403,
        response: { error: 'ad_account_scope_denied' },
      });
      const check = calls.find((c) => c.text.includes('FROM client_channel_accounts'))!;
      expect(check.text).toMatch(/c\.tenant_id = \$1::uuid/);
      expect(check.values).toEqual([TENANT_A, CLIENT_A1, '999']);
      expect(calls.some((c) => c.text.includes('INSERT'))).toBe(false);
      expect(calls.map((c) => c.text)).toContain('ROLLBACK');
    });

    it('a pinned object not tied to the client in this tenant is 403 and nothing is inserted', async () => {
      const { settings, calls } = build(admin(), (text) => (text.includes('SELECT 1 FROM clients') ? { rows: [{ '?column?': 1 }] } : undefined));
      await expect(settings.addPin(staff, { client_id: CLIENT_A1, object_id: 'cmp_other' })).rejects.toMatchObject({
        status: 403,
        response: { error: 'object_scope_denied' },
      });
      const check = calls.find((c) => c.text.includes('FROM daily_performance'))!;
      expect(check.values).toEqual([TENANT_A, CLIENT_A1, 'cmp_other']);
      expect(calls.some((c) => c.text.includes('INSERT'))).toBe(false);
    });

    it('no usable mapping table means the write is refused (fail closed), not allowed', async () => {
      const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
      const { pool } = fakePool();
      const client = {
        query: jest.fn(async (text: string) => {
          if (text.includes('client_channel_accounts') || text.includes('daily_performance')) throw missing;
          return { rows: text.includes('SELECT 1 FROM clients') ? [{}] : [], rowCount: text.includes('SELECT 1 FROM clients') ? 1 : 0 };
        }),
        release: jest.fn(),
      };
      pool.connect.mockImplementation(async () => client as never);
      pool.query.mockImplementation((async () => ({ rows: [{}], rowCount: 1 })) as never);
      const base = new MetaConsoleBase({ databaseUrl: 'x' } as never, { resolve: jest.fn(async () => admin()) } as never);
      (base as unknown as { pool: unknown }).pool = pool;
      const settings = new SettingsService(base);
      await expect(settings.setAutonomy(staff, { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).rejects.toMatchObject({
        response: { error: 'ad_account_mapping_unavailable' },
      });
      await expect(settings.addPin(staff, { client_id: CLIENT_A1, object_id: 'cmp_1' })).rejects.toMatchObject({
        response: { error: 'object_mapping_unavailable' },
      });
    });

    it('act_ prefix and bare id name the same account', () => {
      expect(bareAdAccountId('act_123')).toBe('123');
      expect(bareAdAccountId('123')).toBe('123');
    });
  });

  describe('audit PDF export is audited', () => {
    it('writes one hash-chained audit row with exporter, tenant and row count in the same transaction', async () => {
      const { audit, calls } = build(admin(), (text) => {
        if (text.includes('FROM meta_audit_findings')) {
          return { rows: [{ id: '1', code: 'AUD-06', severity: 'high', object_id: 'o', evidence: { evidence: 'x' }, created_at: 'x' }] };
        }
        return undefined;
      });
      const out = (await audit.pdf(staff, { severity: 'high' })) as { buffer: Buffer };
      expect(out.buffer.subarray(0, 4).toString()).toBe('%PDF');
      const texts = calls.filter((c) => c.via === 'client').map((c) => c.text);
      expect(texts[0]).toBe('BEGIN');
      expect(texts[texts.length - 1]).toBe('COMMIT');
      const insert = calls.find((c) => c.text.includes('INSERT INTO meta_agent_audit_log'))!;
      expect(insert.via).toBe('client');
      const values = insert.values as unknown[];
      expect(values).toContain(TENANT_A);
      expect(values).toContain(USER_A);
      expect(values).toContain('meta_agent.audit.export_pdf');
      expect(JSON.parse(String(values[7]))).toEqual({ rows: 1, severity: 'high', code: null });
    });

    it('audit log off: no export at all (409) and the page is told it cannot export', async () => {
      delete process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED;
      const { audit, calls } = build(admin(), (text) => (text.includes('meta_') ? { rows: [] } : undefined));
      await expect(audit.pdf(staff)).rejects.toBeInstanceOf(ConflictException);
      expect(calls.some((c) => c.text.includes('meta_audit_findings'))).toBe(false);
      const view = (await audit.findings(staff)) as { access: { can_export: boolean; audit_log_enabled: boolean } };
      expect(view.access).toMatchObject({ can_export: false, audit_log_enabled: false });
    });
  });

  describe('feedback reason and comment rules', () => {
    it('today neither a reason list nor a comment limit is configured: free text, no limit', () => {
      expect(feedbackRules()).toEqual({ reason_codes: null, comment_max_chars: null });
      expect(checkFeedbackText('reject', { reason_code: 'Lý do tự do', comment: 'x'.repeat(5000) }, feedbackRules())).toBeNull();
      expect(checkFeedbackText('reject', { reason_code: '  ' }, feedbackRules())).toBe('reason_required');
    });

    it('a configured list and limit are enforced', () => {
      const rules = feedbackRules([param(FEEDBACK_REASON_CODES_KEY, ['policy', 'budget']), param(FEEDBACK_COMMENT_MAX_KEY, 10)]);
      expect(rules).toEqual({ reason_codes: ['policy', 'budget'], comment_max_chars: 10 });
      expect(checkFeedbackText('reject', { reason_code: 'other' }, rules)).toBe('reason_unknown');
      expect(checkFeedbackText('reject', { reason_code: 'policy', comment: '12345678901' }, rules)).toBe('comment_too_long');
      expect(checkFeedbackText('reject', { reason_code: 'policy', comment: '1234567890' }, rules)).toBeNull();
    });

    it('the service rejects a too long comment before any SQL when a limit exists', async () => {
      const { pool, calls } = fakePool();
      const who = principal({ caps: new Set(VIEW_DECIDE) });
      const api = new RecommendationsService({ databaseUrl: 'x' } as never, { resolve: jest.fn(async () => who) } as never);
      (api as unknown as { pool: unknown }).pool = pool;
      api.params = [param(FEEDBACK_COMMENT_MAX_KEY, 5)];
      expect(await api.feedback(staff, REC_ID, { decision: 'accept', comment: '123456' })).toEqual({ ok: false, error: 'comment_too_long' });
      expect(calls).toEqual([]);
    });
  });
});

describe('LLM tab: thresholds come from policy_params, nothing hard-coded', () => {
  const t = { warn: 0.7, light_only: 0.9, stop: 1 };

  it('warn, light-only and stop follow the configured ratios', () => {
    expect(capState(1, 3, t)).toEqual({ ratio: 1 / 3, state: 'ok' });
    expect(capState(2.1, 3, t).state).toBe('warn');
    expect(capState(2.7, 3, t).state).toBe('light_only');
    expect(capState(3, 3, t).state).toBe('stopped');
    expect(capState(2.1, 3, { warn: 0.5, light_only: 0.6, stop: 0.65 }).state).toBe('stopped');
  });

  it('a missing cap or threshold is "not decided" (null), never "ok"', () => {
    expect(capState(1, null, t)).toEqual({ ratio: null, state: null });
    expect(capState(1, 3, { ...t, warn: null }).state).toBeNull();
    expect(worstState(['ok', null])).toBeNull();
    expect(worstState(['stopped', null])).toBe('stopped');
    expect(worstState(['ok', 'light_only', 'warn'])).toBe('light_only');
  });

  it('the API reports thresholds, tenant usage and per-role chat quotas, and no user id or model name', async () => {
    process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED = '1';
    process.env.PTT_META_AGENT_LLM_ENABLED = '1';
    try {
      const { settings, calls } = build(admin(), (text) => {
        if (text.includes('AS tenant_day')) return { rows: [{ tenant_day: '2.80', tenant_month: '10' }] };
        if (text.includes('top_user_usd')) return { rows: [{ role_name: 'media_buyer', top_user_usd: '20', users: 2 }] };
        return text.includes('meta_llm_spend') ? { rows: [] } : undefined;
      });
      const out = (await settings.llm(staff)) as unknown as {
        thresholds: Record<string, number>;
        tenant: Array<{ key: string; state: string; cap_usd: number }>;
        state: string;
        role_quotas: Array<{ role: string; cap_usd: number; state: string; users: number }>;
      };
      expect(out.thresholds).toEqual({ warn: 0.7, light_only: 0.9, stop: 1 });
      expect(out.tenant).toEqual([
        expect.objectContaining({ key: 'tenant_day', cap_usd: 3, state: 'light_only' }),
        expect.objectContaining({ key: 'tenant_month', cap_usd: 60, state: 'ok' }),
      ]);
      expect(out.state).toBe('light_only');
      expect(out.role_quotas.find((r) => r.role === 'media_buyer')).toMatchObject({ cap_usd: 25, state: 'warn', users: 2 });
      expect(out.role_quotas.find((r) => r.role === 'approver')).toMatchObject({ cap_usd: 5, state: 'ok', users: 0 });
      expect(JSON.stringify(out)).not.toMatch(/claude|haiku|sonnet|opus/i);
      const day = calls.find((c) => c.text.includes('AS tenant_day'))!;
      expect(day.values).toEqual([TENANT_A, 'Asia/Ho_Chi_Minh']);
      expect(day.text).toContain("status IN ('reserved', 'posted')");
      expect(JSON.stringify(out)).not.toContain('user_id');

      settings.params = settings.params.filter((row) => !row.key.startsWith('llm.cap_') && row.key !== 'agents.role_monthly_cap_usd');
      const unset = (await settings.llm(staff)) as unknown as { state: string | null; role_quotas: unknown; thresholds: Record<string, unknown> };
      expect(unset.thresholds).toEqual({ warn: null, light_only: null, stop: null });
      expect(unset.state).toBeNull();
      expect(unset.role_quotas).toBeNull();
    } finally {
      delete process.env.PTT_META_AGENT_LLM_ENABLED;
      delete process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED;
    }
  });
});
