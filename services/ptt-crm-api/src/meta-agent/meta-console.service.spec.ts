import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AuditFullService } from './audit-full.service';
import { publicAuditLines } from './audit-pdf';
import { anyC20PageEnabled, C20_CAPS, MetaConsoleBase } from './meta-console.base';
import { MetaConsoleModule, metaConsoleImports } from './meta-console.module';
import { PreflightService } from './preflight.service';
import { maxAutonomyLevel, SettingsService } from './settings.service';
import { CLIENT_A1, CLIENT_A2, CLIENT_B1, TENANT_A, USER_A, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';
import type { MetaPrincipal } from './meta-principal.service';

const FLAG_NAMES = [
  'PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED',
  'PTT_META_AGENT_LLM_ENABLED',
  'PTT_META_AGENT_PREFLIGHT_ENABLED',
  'PTT_META_AGENT_AUDIT_FULL_ENABLED',
  'PTT_META_AGENT_AUDIT_LOG_ENABLED',
  'PTT_META_AGENT_TENANT_RLS_ENABLED',
] as const;

const ALL = Object.values(C20_CAPS);
const admin = (extra: Partial<MetaPrincipal> = {}) =>
  principal({ roles: ['admin_tenant'], tenantWide: true, clientIds: [], caps: new Set(ALL), ...extra });

describe('C20 console services (settings, pre-flight, full audit)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of FLAG_NAMES) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED = '1';
    process.env.PTT_META_AGENT_PREFLIGHT_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_FULL_ENABLED = '1';
    process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED = '1';
    process.env.PTT_META_AGENT_LLM_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
  });

  afterEach(() => {
    for (const name of FLAG_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function build(who: MetaPrincipal, handler: Handler = () => undefined) {
    const { pool, calls } = fakePool(handler);
    const resolve = jest.fn(async () => who);
    const base = new MetaConsoleBase({ databaseUrl: 'postgres://127.0.0.1/unused' } as never, { resolve } as never);
    (base as unknown as { pool: unknown }).pool = pool;
    return {
      settings: new SettingsService(base),
      preflight: new PreflightService(base),
      audit: new AuditFullService(base),
      calls,
      resolve,
    };
  }
  const staff = staffJwt(USER_A);

  describe('one flag per page, default OFF', () => {
    it('mounts nothing and touches nothing when every page flag is off', async () => {
      for (const name of FLAG_NAMES) delete process.env[name];
      expect(anyC20PageEnabled()).toBe(false);
      expect(metaConsoleImports()).toEqual([MetaConsoleModule]);
      const { settings, preflight, audit, calls, resolve } = build(admin());
      expect(await settings.overview(staff)).toEqual({ ok: false, error: 'settings_disabled' });
      expect(await settings.listAutonomy(staff)).toEqual({ ok: false, error: 'settings_disabled' });
      expect(await settings.setAutonomy(staff, { client_id: CLIENT_A1, ad_account_id: 'act_1', level: 'L1' })).toEqual({
        ok: false,
        error: 'settings_disabled',
      });
      expect(await preflight.overview(staff)).toEqual({ ok: false, error: 'preflight_disabled' });
      expect(await audit.findings(staff)).toEqual({ ok: false, error: 'audit_full_disabled' });
      expect(await audit.pdf(staff)).toEqual({ error: 'audit_full_disabled' });
      expect(resolve).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it('each page flag mounts the module, and the pages are independent', async () => {
      for (const name of FLAG_NAMES) delete process.env[name];
      process.env.PTT_META_AGENT_PREFLIGHT_ENABLED = '1';
      expect(metaConsoleImports()).toHaveLength(1);
      const { settings, preflight } = build(admin(), (text) => (text.includes('FROM clients') ? { rows: [] } : undefined));
      expect(await settings.listAutonomy(staff)).toEqual({ ok: false, error: 'settings_disabled' });
      expect((await preflight.overview(staff)).ok).toBe(true);
    });

    it('the LLM tab has its own flag and shows no model picker', async () => {
      delete process.env.PTT_META_AGENT_LLM_ENABLED;
      const { settings } = build(admin());
      expect(await settings.llm(staff)).toEqual({ ok: false, error: 'llm_disabled' });
      process.env.PTT_META_AGENT_LLM_ENABLED = '1';
      const on = build(admin(), (text) => (text.includes('meta_llm_spend') ? { rows: [] } : undefined));
      const out = (await on.settings.llm(staff)) as { ok: boolean; model_selectable: boolean; month_total_usd: string };
      expect(out.ok).toBe(true);
      expect(out.model_selectable).toBe(false);
      expect(out.month_total_usd).toBe('0.0000');
    });
  });

  describe('caps come from the server principal', () => {
    it('refuses every read and write without the matching cap', async () => {
      const { settings, preflight, audit, calls } = build(principal({ caps: new Set() }));
      await expect(settings.overview(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.listAutonomy(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.listParams(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.listRoles(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.llm(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.addPin(staff, { client_id: CLIENT_A1, object_id: 'cmp_1' })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.setPlaybook(staff, { client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: true })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(preflight.overview(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(audit.findings(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(audit.pdf(staff)).rejects.toBeInstanceOf(ForbiddenException);
      expect(calls).toEqual([]);
    });

    it('a viewer of settings cannot edit playbooks, read roles or see LLM numbers', async () => {
      const viewer = principal({ caps: new Set([C20_CAPS.settingsView, C20_CAPS.pinWrite]) });
      const { settings } = build(viewer);
      await expect(settings.setPlaybook(staff, { client_id: CLIENT_A1, playbook_code: 'PB-01', enabled: true })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(settings.listRoles(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(settings.llm(staff)).rejects.toBeInstanceOf(ForbiddenException);
      const params = (await settings.listParams(staff)) as { rows: Array<{ key: string }> };
      expect(params.rows.some((row) => row.key.startsWith('llm.'))).toBe(false);
      expect(params.rows.some((row) => row.key === 'autonomy.max_level')).toBe(true);
    });

    it('the admin sees LLM caps in the params tab, with null kept as null', async () => {
      const { settings } = build(admin());
      const params = (await settings.listParams(staff)) as { rows: Array<{ key: string; value: unknown; status: string }> };
      expect(params.rows.some((row) => row.key.startsWith('llm.'))).toBe(true);
      const unset = params.rows.filter((row) => row.status === 'null');
      expect(unset.length).toBeGreaterThan(0);
      expect(unset.every((row) => row.value === null)).toBe(true);
    });
  });

  describe('autonomy', () => {
    const body = { client_id: CLIENT_A1, ad_account_id: 'act_000001', level: 'L1' };

    it('never accepts L2 or above: autonomy.max_level is L1', async () => {
      expect(maxAutonomyLevel()).toBe('L1');
      const { settings, calls } = build(admin());
      for (const level of ['L2', 'L3', 'ALLOW_AUTO', '', 'l1 ']) {
        await expect(settings.setAutonomy(staff, { ...body, level })).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(calls).toEqual([]);
    });

    it('refuses a write when the audit log is off, before any SQL', async () => {
      delete process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED;
      const { settings, calls } = build(admin());
      await expect(settings.setAutonomy(staff, body)).rejects.toBeInstanceOf(ConflictException);
      await expect(settings.addPin(staff, { client_id: CLIENT_A1, object_id: 'cmp_1' })).rejects.toBeInstanceOf(ConflictException);
      expect(calls).toEqual([]);
    });

    it('rejects bad ids before any SQL', async () => {
      const { settings, calls } = build(admin());
      await expect(settings.setAutonomy(staff, { ...body, client_id: 'x' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(settings.setAutonomy(staff, { ...body, ad_account_id: 'act 1; drop' })).rejects.toBeInstanceOf(BadRequestException);
      expect(calls).toEqual([]);
    });

    it('a staff user cannot set a client outside the assigned scope (403, no write)', async () => {
      const assigned = principal({ caps: new Set([C20_CAPS.settingsView, C20_CAPS.autonomyManage]), clientIds: [CLIENT_A1] });
      const { settings, calls } = build(assigned);
      await expect(settings.setAutonomy(staff, { ...body, client_id: CLIENT_A2 })).rejects.toMatchObject({
        response: { error: 'client_scope_denied' },
      });
      await expect(settings.setAutonomy(staff, { ...body, client_id: CLIENT_B1 })).rejects.toMatchObject({
        response: { error: 'client_scope_denied' },
      });
      expect(calls.some((c) => c.text.includes('INSERT'))).toBe(false);
    });

    it('a lower-only role can drop to L0 but not raise to L1', async () => {
      const buyer = principal({ caps: new Set([C20_CAPS.settingsView, C20_CAPS.autonomyLower]), clientIds: [CLIENT_A1] });
      const owned = (level: string): Handler => (text) => {
        if (text.includes('FROM client_channel_accounts')) return { rows: [{ '?column?': 1 }] };
        return text.includes('FROM meta_autonomy_settings') ? { rows: [{ level }] } : undefined;
      };
      const lower = build(buyer, owned('L1'));
      await expect(lower.settings.setAutonomy(staff, { ...body, level: 'L0' })).resolves.toMatchObject({ ok: true, level: 'L0' });
      const raise = build(buyer, owned('L0'));
      await expect(raise.settings.setAutonomy(staff, body)).rejects.toMatchObject({ response: { error: 'lower_only' } });
      expect(raise.calls.some((c) => c.text.includes('INSERT INTO meta_autonomy_settings'))).toBe(false);
    });

    it('writes the change and its audit row in ONE transaction, with actor from the session', async () => {
      const { settings, calls } = build(admin(), (text) =>
        text.includes('SELECT 1 FROM clients') || text.includes('FROM client_channel_accounts') ? { rows: [{ '?column?': 1 }] } : undefined,
      );
      await settings.setAutonomy(staff, { ...body, ...({ actor_id: 'forged', tenant_id: 'forged' } as object) });
      const texts = calls.filter((c) => c.via === 'client').map((c) => c.text);
      expect(texts[0]).toBe('BEGIN');
      expect(texts[texts.length - 1]).toBe('COMMIT');
      const insert = calls.find((c) => c.text.includes('INSERT INTO meta_autonomy_settings'))!;
      expect((insert.values as unknown[])[1]).toBe(TENANT_A);
      expect((insert.values as unknown[])[5]).toBe(USER_A);
      expect(calls.some((c) => c.text.includes('INSERT INTO meta_agent_audit_log'))).toBe(true);
      expect(calls.every((c) => c.via === 'client' || !c.text.includes('INSERT'))).toBe(true);
    });
  });

  describe('every statement carries the session tenant, with the RLS flag off', () => {
    it('lists filter by tenant_id = $1 and assigned callers also by client', async () => {
      const assigned = principal({ caps: new Set(ALL), clientIds: [CLIENT_A1] });
      const { settings, preflight, calls } = build(assigned, (text) => (text.includes('FROM clients') ? { rows: [] } : undefined));
      await settings.listAutonomy(staff);
      await settings.listPlaybooks(staff);
      await settings.listPins(staff);
      await preflight.overview(staff);
      const reads = calls.filter((c) => /FROM (meta_|clients)/.test(c.text));
      expect(reads.length).toBeGreaterThanOrEqual(8);
      for (const call of reads) {
        expect(call.text).toMatch(/tenant_id = \$1::uuid/);
        expect((call.values as unknown[])[0]).toBe(TENANT_A);
      }
      const scoped = reads.filter((c) => /meta_(autonomy_settings|playbooks|object_pins|preflight)/.test(c.text));
      for (const call of scoped) {
        expect(call.text).toMatch(/client_id = ANY\(\$\d+::uuid\[\]\)/);
        expect((call.values as unknown[]).some((v) => Array.isArray(v) && v.includes(CLIENT_A1))).toBe(true);
      }
    });

    it('an assigned user with no clients gets an empty answer without reading other clients', async () => {
      const none = principal({ caps: new Set(ALL), clientIds: [] });
      const { settings, preflight, calls } = build(none);
      expect(((await settings.listPins(staff)) as { rows: unknown[] }).rows).toEqual([]);
      expect((await preflight.overview(staff)) as object).toMatchObject({ ok: true, checks: [] });
      expect(calls.some((c) => c.text.includes('meta_object_pins'))).toBe(false);
      expect(calls.some((c) => c.text.includes('meta_preflight_checks'))).toBe(false);
    });

    it('pre-flight with a client outside the scope is 403, not an empty list', async () => {
      const assigned = principal({ caps: new Set(ALL), clientIds: [CLIENT_A1] });
      const { preflight } = build(assigned);
      await expect(preflight.overview(staff, { client_id: CLIENT_A2 })).rejects.toMatchObject({
        response: { error: 'client_scope_denied' },
      });
      await expect(preflight.overview(staff, { client_id: 'nope' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(preflight.overview(staff, { verdict: 'MAYBE' })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('full audit', () => {
    it('findings have no client column, so only tenant-wide roles may read or export them', async () => {
      const assigned = principal({ caps: new Set(ALL), clientIds: [CLIENT_A1] });
      const { audit, calls } = build(assigned);
      await expect(audit.findings(staff)).rejects.toMatchObject({ response: { error: 'audit_scope_tenant_only' } });
      await expect(audit.pdf(staff)).rejects.toMatchObject({ response: { error: 'audit_scope_tenant_only' } });
      expect(calls).toEqual([]);
    });

    it('marks a rule with a blank threshold as unconfigured and masks PII in evidence', async () => {
      const { audit } = build(admin(), (text) => {
        if (text.includes('FROM meta_audit_findings')) {
          return {
            rows: [
              { id: '1', code: 'AUD-10', severity: 'low', object_id: 'account', evidence: { evidence: 'chưa cấu hình' }, created_at: 'x' },
              { id: '2', code: 'AUD-06', severity: 'high', object_id: 'aud_1', evidence: { evidence: 'Gọi 0901234567 hoặc a@b.invalid' }, created_at: 'x' },
            ],
          };
        }
        return undefined;
      });
      const out = (await audit.findings(staff)) as { findings: Array<{ code: string; unconfigured: boolean; evidence: string }> };
      expect(out.findings.find((f) => f.code === 'AUD-10')!.unconfigured).toBe(true);
      const masked = out.findings.find((f) => f.code === 'AUD-06')!;
      expect(masked.unconfigured).toBe(false);
      expect(masked.evidence).not.toMatch(/0901234567|a@b\.invalid/);
    });

    it('validates filters before any SQL', async () => {
      const { audit, calls } = build(admin());
      await expect(audit.findings(staff, { severity: 'catastrophic' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(audit.findings(staff, { code: "AUD-1'; --" })).rejects.toBeInstanceOf(BadRequestException);
      expect(calls).toEqual([]);
    });

    it('the PDF lines drop names, phones and emails (same rule as audit_public_lines)', () => {
      const lines = publicAuditLines([
        { code: 'AUD-06', severity: 'high', object_id: 'aud_1', evidence: 'Liên hệ 0901234567 và a@b.invalid', name: 'Nguyễn Văn A', phone: '0901234567' },
      ]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toMatch(/0901234567|a@b\.invalid|Nguyễn Văn A/);
      expect(lines[0]).toContain('AUD-06');
    });
  });

  it('the role list shows names, never emails, and only caps of the Meta Agent area', async () => {
    const { settings } = build(admin(), (text) => {
      if (text.includes('tenant_role_assignments')) {
        return { rows: [{ role_code: 'approver', user_ref: USER_A, display_name: null }] };
      }
      return undefined;
    });
    const out = (await settings.listRoles(staff)) as {
      assignments: Array<Record<string, unknown>>;
      templates: Array<{ role_code: string; caps: string[] }>;
    };
    expect(out.assignments[0]).toEqual({ role_code: 'approver', display_name: `Người dùng ${USER_A.slice(0, 8)}` });
    expect(Object.keys(out.assignments[0])).not.toContain('user_ref');
    const approver = out.templates.find((t) => t.role_code === 'approver')!;
    expect(approver.caps).toContain('meta_agent_rec:decide');
    expect(approver.caps.some((cap) => cap.startsWith('content:'))).toBe(false);
  });
});
