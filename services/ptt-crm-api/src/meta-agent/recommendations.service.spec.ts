import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { recommendationsImports } from './recommendations.module';
import { RecommendationsService } from './recommendations.service';
import {
  CLIENT_A1,
  CLIENT_A2,
  REC_ID,
  TENANT_A,
  TENANT_B,
  USER_A,
  fakePool,
  principal,
  staffJwt,
  type Handler,
} from './meta-agent-testkit-spec';
import type { MetaPrincipal } from './meta-principal.service';

const FLAGS = ['PTT_META_AGENT_RECOMMENDATIONS_ENABLED', 'PTT_META_AGENT_TENANT_RLS_ENABLED'] as const;

describe('meta recommendations API (server side)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
  });

  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function build(who: MetaPrincipal | (() => Promise<MetaPrincipal>), handler: Handler = () => undefined) {
    const { pool, calls } = fakePool(handler);
    const resolve = jest.fn(typeof who === 'function' ? who : async () => who);
    const api = new RecommendationsService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never, { resolve } as never);
    (api as unknown as { pool: unknown }).pool = pool;
    return { api, calls, resolve, pool };
  }

  const staff = staffJwt(USER_A);

  it('does not mount, resolve a user or query when the flag is off', async () => {
    delete process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED;
    expect(recommendationsImports()).toEqual([]);
    const { api, calls, resolve } = build(principal());
    expect(await api.list(staff)).toEqual({ ok: false, error: 'recommendations_disabled' });
    expect(await api.feedback(staff, REC_ID, { decision: 'accept' })).toEqual({ ok: false, error: 'recommendations_disabled' });
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  describe('caps come from the server principal', () => {
    it('refuses a viewer without the view cap, whatever the browser claims', async () => {
      const { api, calls } = build(principal({ caps: new Set() }));
      await expect(api.list(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(api.kpi(staff)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(api.detail(staff, REC_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(calls).toEqual([]);
    });

    it('refuses feedback without the decide cap before touching the database', async () => {
      const { api, calls } = build(principal({ caps: new Set(['meta_agent_rec:view']) }));
      await expect(api.feedback(staff, REC_ID, { decision: 'accept' })).rejects.toMatchObject({
        response: { error: 'missing_cap' },
      });
      expect(calls).toEqual([]);
    });
  });

  describe('list', () => {
    it('always filters by the tenant of the principal, with the RLS flag OFF', async () => {
      const { api, calls } = build(principal({ tenantWide: true, clientIds: [] }));
      await api.list(staff, { status: 'chờ duyệt' });
      expect(calls[0].text).toContain('r.tenant_id = $1::uuid');
      expect(calls[0].values?.[0]).toBe(TENANT_A);
      expect(calls[0].text).toContain('r.status = $2');
      expect(calls[0].text).toContain('LEFT JOIN clients c ON c.id = r.client_id AND c.tenant_id = r.tenant_id');
      expect(calls[0].text).toContain('c.name AS client_name');
      expect(calls[0].text).not.toContain('evidence');
      expect(calls[0].text).not.toContain('ANY(');
    });

    it('limits an assigned staff user to the assigned clients in SQL', async () => {
      const { api, calls } = build(principal({ clientIds: [CLIENT_A1, CLIENT_A2] }));
      await api.list(staff);
      expect(calls[0].text).toContain('r.client_id = ANY($2::uuid[])');
      expect(calls[0].values).toEqual([TENANT_A, [CLIENT_A1, CLIENT_A2]]);
    });

    it('returns an empty list, with no query, for a staff user assigned to nobody', async () => {
      const { api, calls } = build(principal({ clientIds: [] }));
      expect(await api.list(staff)).toMatchObject({ ok: true, rows: [] });
      expect(calls).toEqual([]);
    });

    it('answers 403, not an empty list, for a client_id outside the assignment', async () => {
      const { api, calls } = build(principal({ clientIds: [CLIENT_A1] }));
      await expect(api.list(staff, { client_id: CLIENT_A2 })).rejects.toMatchObject({
        response: { error: 'client_scope_denied' },
      });
      expect(calls).toEqual([]);
    });

    it('answers 403 for a tenant-wide admin asking for a client of another tenant', async () => {
      const { api, calls } = build(principal({ tenantWide: true, clientIds: [] }), (text) =>
        text.includes('FROM clients WHERE id') ? { rows: [], rowCount: 0 } : undefined,
      );
      await expect(api.list(staff, { client_id: CLIENT_A2 })).rejects.toBeInstanceOf(ForbiddenException);
      expect(calls[0].text).toContain('tenant_id = $2::uuid');
      expect(calls[0].values).toEqual([CLIENT_A2, TENANT_A]);
    });

    it('rejects a bad status or client id without a query', async () => {
      const { api, calls } = build(principal());
      expect(await api.list(staff, { status: 'x' })).toEqual({ ok: false, error: 'status_unknown' });
      expect(await api.list(staff, { client_id: 'nope' })).toEqual({ ok: false, error: 'client_id_invalid' });
      expect(calls).toEqual([]);
    });

    it('marks can_decide only for a pending, unexpired row (DENY stays decidable as reject only) when the caller may decide', async () => {
      const row = (id: string, extra: Record<string, unknown>) => ({
        id,
        client_id: CLIENT_A1,
        client_name: 'Khách mẫu',
        status: 'chờ duyệt',
        expired: false,
        ...extra,
      });
      const rows = [
        row('00000000-0000-4000-8000-000000000001', {}),
        row('00000000-0000-4000-8000-000000000002', { expired: true }),
        row('00000000-0000-4000-8000-000000000003', {}),
        row('00000000-0000-4000-8000-000000000004', { status: 'accepted_manual' }),
      ];
      const handler: Handler = (text) => {
        if (text.includes('FROM meta_recommendations r')) return { rows };
        if (text.includes('to_regclass')) return { rows: [{ t: 'meta_policy_evaluations' }] };
        if (text.includes('FROM meta_policy_evaluations')) {
          return { rows: [{ recommendation_id: '00000000-0000-4000-8000-000000000003', decision: 'DENY', explanation: 'Ad set đang học' }] };
        }
        return undefined;
      };
      const { api } = build(principal(), handler);
      const out = await api.list(staff);
      const flags = (out.rows as Array<{ id: string; can_decide: boolean; expired?: unknown; client_name: string }>).map((r) => [
        r.id.slice(-1),
        r.can_decide,
      ]);
      expect(flags).toEqual([
        ['1', true],
        ['2', false],
        ['3', true],
        ['4', false],
      ]);
      expect((out.rows as Array<{ expired?: unknown }>)[0].expired).toBeUndefined();
      expect((out.rows as Array<{ client_name: string }>)[0].client_name).toBe('Khách mẫu');
      expect(out.access).toEqual({ can_decide: true, scope: 'assigned' });
    });

    it('a view-only caller never gets can_decide', async () => {
      const handler: Handler = (text) =>
        text.includes('FROM meta_recommendations r')
          ? { rows: [{ id: REC_ID, client_id: CLIENT_A1, status: 'chờ duyệt', expired: false }] }
          : { rows: [{ t: null }] };
      const { api } = build(principal({ caps: new Set(['meta_agent_rec:view']) }), handler);
      const out = await api.list(staff);
      expect((out.rows as Array<{ can_decide: boolean }>)[0].can_decide).toBe(false);
      expect(out.access).toEqual({ can_decide: false, scope: 'assigned' });
    });
  });

  describe('detail', () => {
    it('is tenant and client scoped, and a row outside the scope is a 404', async () => {
      const { api, calls } = build(principal({ clientIds: [CLIENT_A1] }), () => ({ rows: [] }));
      await expect(api.detail(staff, REC_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(calls[0].text).toContain('r.tenant_id = $2::uuid');
      expect(calls[0].text).toContain('r.client_id = ANY($3::uuid[])');
      expect(calls[0].values).toEqual([REC_ID, TENANT_A, [CLIENT_A1]]);
    });

    it('rejects a malformed id without a query', async () => {
      const { api, calls } = build(principal());
      expect(await api.detail(staff, 'x')).toEqual({ ok: false, error: 'id_invalid' });
      expect(calls).toEqual([]);
    });
  });

  describe('kpi', () => {
    it('counts only the caller scope, joined back to the recommendation client', async () => {
      const { api, calls } = build(principal({ clientIds: [CLIENT_A1] }));
      await api.kpi(staff);
      expect(calls[0].text).toContain('JOIN meta_recommendations r ON r.tenant_id = f.tenant_id AND r.id = f.recommendation_id');
      expect(calls[0].text).toContain('f.tenant_id = $1::uuid');
      expect(calls[0].text).toContain('r.client_id = ANY($2::uuid[])');
      expect(calls[0].values).toEqual([TENANT_A, [CLIENT_A1]]);
    });

    it('counts the whole own tenant for a tenant-wide admin, still filtered by tenant', async () => {
      const { api, calls } = build(principal({ tenantWide: true, clientIds: [] }));
      await api.kpi(staff);
      expect(calls[0].values).toEqual([TENANT_A]);
      expect(calls[0].text).not.toContain('ANY(');
    });

    it('returns no counts, with no query, for a staff user assigned to nobody', async () => {
      const { api, calls } = build(principal({ clientIds: [] }));
      expect(await api.kpi(staff)).toEqual({ ok: true, rows: [] });
      expect(calls).toEqual([]);
    });
  });

  describe('feedback', () => {
    const pending = { status: 'chờ duyệt', expired: false };

    function decideHandler(over: { found?: unknown; policy?: string; updated?: number } = {}): Handler {
      return (text) => {
        if (text.includes('FOR UPDATE')) return { rows: over.found === null ? [] : [over.found ?? pending] };
        if (text.includes('to_regclass')) return { rows: [{ t: over.policy ? 'meta_policy_evaluations' : null }] };
        if (text.includes('FROM meta_policy_evaluations')) return { rows: [{ decision: over.policy }] };
        if (text.startsWith('UPDATE')) return { rows: [], rowCount: over.updated ?? 1 };
        return { rows: [], rowCount: 1 };
      };
    }

    it('records the authenticated user as decided_by and ignores a value sent in the body', async () => {
      const { api, calls } = build(principal(), decideHandler());
      const out = await api.feedback(staff, REC_ID, {
        decision: 'accept',
        decided_by: 'someone-else',
      } as never);
      expect(out).toEqual({ ok: true, status: 'accepted_manual' });
      const insert = calls.find((call) => call.text.includes('INSERT INTO meta_recommendation_feedback'));
      expect(insert?.values?.[6]).toBe(USER_A);
      expect(JSON.stringify(insert?.values)).not.toContain('someone-else');
    });

    it('runs lock, update and insert in one transaction', async () => {
      const { api, calls } = build(principal(), decideHandler());
      await api.feedback(staff, REC_ID, { decision: 'postpone' });
      const clientCalls = calls.filter((call) => call.via === 'client').map((call) => call.text.split('\n')[0].trim());
      expect(clientCalls[0]).toBe('BEGIN');
      expect(clientCalls[clientCalls.length - 1]).toBe('COMMIT');
      const body = clientCalls.join('|');
      expect(body.indexOf('SELECT status')).toBeLessThan(body.indexOf('UPDATE meta_recommendations'));
      expect(body.indexOf('UPDATE meta_recommendations')).toBeLessThan(body.indexOf('INSERT INTO meta_recommendation_feedback'));
      expect(calls.some((call) => call.via === 'pool')).toBe(false);
    });

    it('rolls back when the insert fails, so a status never changes without its feedback row', async () => {
      const handler: Handler = (text, values) => {
        if (text.includes('INSERT INTO meta_recommendation_feedback')) throw new Error('boom');
        return decideHandler()(text, values);
      };
      const { api, calls } = build(principal(), handler);
      await expect(api.feedback(staff, REC_ID, { decision: 'accept' })).rejects.toThrow('boom');
      const names = calls.filter((call) => call.via === 'client').map((call) => call.text.trim());
      expect(names).toContain('ROLLBACK');
      expect(names).not.toContain('COMMIT');
    });

    it('the update statement itself refuses an expired or already decided row', async () => {
      const { api, calls } = build(principal(), decideHandler());
      await api.feedback(staff, REC_ID, { decision: 'accept' });
      const update = calls.find((call) => call.text.startsWith('UPDATE'))!;
      expect(update.text).toContain("status = 'chờ duyệt'");
      expect(update.text).toContain('(expires_at IS NULL OR expires_at > now())');
      expect(update.text).toContain('tenant_id = $2::uuid');
    });

    it('answers a clear 409 for an expired recommendation and writes nothing', async () => {
      const { api, calls } = build(principal(), decideHandler({ found: { status: 'chờ duyệt', expired: true } }));
      await expect(api.feedback(staff, REC_ID, { decision: 'accept' })).rejects.toMatchObject({
        response: { error: 'recommendation_expired' },
      });
      expect(calls.some((call) => call.text.startsWith('UPDATE') || call.text.includes('INSERT'))).toBe(false);
      expect(calls.some((call) => call.text.trim() === 'ROLLBACK')).toBe(true);
    });

    it('answers 409 when the row is no longer pending', async () => {
      const { api } = build(principal(), decideHandler({ found: { status: 'accepted_manual', expired: false } }));
      await expect(api.feedback(staff, REC_ID, { decision: 'reject', reason_code: 'x' })).rejects.toBeInstanceOf(ConflictException);
    });

    it('answers 409 when the update loses a race', async () => {
      const { api } = build(principal(), decideHandler({ updated: 0 }));
      await expect(api.feedback(staff, REC_ID, { decision: 'accept' })).rejects.toMatchObject({ response: { error: 'not_pending' } });
    });

    it('refuses accept, edit_accept and postpone on a policy DENY row; reject is still allowed', async () => {
      for (const decision of ['accept', 'edit_accept', 'postpone']) {
        const { api, calls } = build(principal(), decideHandler({ policy: 'DENY' }));
        await expect(api.feedback(staff, REC_ID, { decision })).rejects.toMatchObject({
          response: { error: 'rejected_by_policy' },
        });
        expect(calls.some((call) => call.text.startsWith('UPDATE'))).toBe(false);
      }
      const { api } = build(principal(), decideHandler({ policy: 'DENY' }));
      expect(await api.feedback(staff, REC_ID, { decision: 'reject', reason_code: 'Chặn theo policy' })).toEqual({
        ok: true,
        status: 'từ chối',
      });
    });

    it('answers 404 for a recommendation of another client or tenant, and never updates it', async () => {
      const { api, calls } = build(principal({ clientIds: [CLIENT_A1] }), decideHandler({ found: null }));
      await expect(api.feedback(staff, REC_ID, { decision: 'accept' })).rejects.toBeInstanceOf(NotFoundException);
      const lock = calls.find((call) => call.text.includes('FOR UPDATE'))!;
      expect(lock.text).toContain('tenant_id = $2::uuid');
      expect(lock.text).toContain('client_id = ANY($3::uuid[])');
      expect(lock.values).toEqual([REC_ID, TENANT_A, [CLIENT_A1]]);
      expect(calls.some((call) => call.text.startsWith('UPDATE'))).toBe(false);
    });

    it('validates the decision and the reject reason before any database work', async () => {
      const { api, calls } = build(principal(), decideHandler());
      expect(await api.feedback(staff, REC_ID, { decision: 'delete' })).toEqual({ ok: false, error: 'decision_unknown' });
      expect(await api.feedback(staff, REC_ID, { decision: 'reject' })).toEqual({ ok: false, error: 'reason_required' });
      expect(await api.feedback(staff, 'nope', { decision: 'accept' })).toEqual({ ok: false, error: 'id_invalid' });
      expect(calls).toEqual([]);
    });
  });

  describe('per-request tenant', () => {
    it('two requests of different tenants running at once never mix tenants (RLS flag on)', async () => {
      process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '1';
      const seen: Array<{ gucTenant?: string; sqlTenant?: unknown }> = [];
      const make = (tenant: string) => {
        const { pool } = fakePool();
        let guc: string | undefined;
        (pool as unknown as { connect: unknown }).connect = jest.fn(async () => ({
          query: jest.fn(async (text: string, values?: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, tenant === TENANT_A ? 15 : 1));
            if (text.includes("set_config('app.tenant_id'")) guc = String(values?.[0]);
            if (text.includes('FROM meta_recommendations r')) seen.push({ gucTenant: guc, sqlTenant: values?.[0] });
            return { rows: [], rowCount: 0 };
          }),
          release: jest.fn(),
        }));
        return pool;
      };
      const mkApi = (tenant: string) => {
        const api = new RecommendationsService(
          { databaseUrl: 'postgres://127.0.0.1/unused' } as never,
          { resolve: async () => principal({ tenantId: tenant, tenantWide: true, clientIds: [] }) } as never,
        );
        (api as unknown as { pool: unknown }).pool = make(tenant);
        return api;
      };
      await Promise.all([mkApi(TENANT_A).list(staff), mkApi(TENANT_B).list(staff), mkApi(TENANT_A).list(staff), mkApi(TENANT_B).list(staff)]);
      expect(seen).toHaveLength(4);
      for (const item of seen) expect(item.gucTenant).toBe(item.sqlTenant);
      expect(new Set(seen.map((item) => item.gucTenant))).toEqual(new Set([TENANT_A, TENANT_B]));
    });
  });
});
