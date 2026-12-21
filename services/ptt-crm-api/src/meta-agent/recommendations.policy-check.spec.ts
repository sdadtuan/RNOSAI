import { Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Gd3InternalClient, type Gd3Reply } from './meta-gd3-forward';
import { GD3_KEY_ENV, TENANT_WIDE_SCOPE, type Gd3Identity } from './meta-gd3-signature';
import { RecommendationsService, policyCheckEnabled } from './recommendations.service';
import { CLIENT_A1, CLIENT_A2, REC_ID, TENANT_A, USER_A, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

/**
 * S2-1: after an accepted recommendation has committed its DRAFT ChangeRequest, Nest asks ptt_meta/cr_api.py for the
 * create-stage policy check (signed, server to server). A failure never undoes the decision: the CR stays DRAFT and the
 * answer says change_request_policy 'pending'. No network: the client is a fake, or fetch is replaced.
 */
const FLAGS = [
  'PTT_META_AGENT_RECOMMENDATIONS_ENABLED',
  'PTT_META_AGENT_TENANT_RLS_ENABLED',
  'PTT_META_AGENT_CR_CORE_ENABLED',
  'PTT_META_AGENT_EXECUTOR_ENABLED',
  'PTT_META_AGENT_AUDIT_LOG_ENABLED',
  GD3_KEY_ENV,
  'PTT_META_GD3_API_INTERNAL_URL',
] as const;

const handler: Handler = (text, values) => {
  if (text.includes('FOR UPDATE')) return { rows: [{ status: 'chờ duyệt', expired: false }] };
  if (text.includes('to_regclass')) return { rows: [{ t: null }] };
  if (text.startsWith('UPDATE meta_recommendations')) return { rows: [], rowCount: 1 };
  if (text.includes('FROM meta_recommendations WHERE id')) {
    return {
      rows: [{
        client_id: CLIENT_A1, ad_account_id: 'act_1', object_id: 'obj-1', type: 'increase_budget', playbook_code: 'FR-6.1',
        risk_level: 'R2', action: { old: 100000, new: 120000 }, evidence: {},
      }],
    };
  }
  if (text.startsWith('INSERT INTO campaign_write_requests')) return { rows: [{ id: values?.[0], status: 'DRAFT' }] };
  if (text.includes("status IN ('pending_approval', 'approved')")) return { rows: [] };
  if (text.startsWith('INSERT INTO meta_cr_object_locks')) return { rows: [{ cr_id: values?.[3] }] };
  if (text.startsWith('INSERT INTO meta_workflow_state')) return { rows: [{ workflow_id: values?.[1] }] };
  return { rows: [], rowCount: 1 };
};

type Forward = (method: 'GET' | 'POST', path: string, query: Record<string, unknown>, body: unknown, who: Gd3Identity) => Promise<Gd3Reply>;

describe('accepted recommendation -> cr_api policy check (S2-1)', () => {
  const saved: Record<string, string | undefined> = {};
  const staff = staffJwt(USER_A);

  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    process.env.PTT_META_AGENT_EXECUTOR_ENABLED = '1';
    delete process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED;
    delete process.env[GD3_KEY_ENV];
    delete process.env.PTT_META_GD3_API_INTERNAL_URL;
  });

  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    jest.restoreAllMocks();
  });

  function build(forward?: Forward, who = principal()) {
    const { pool, calls } = fakePool(handler);
    const committedAt: number[] = [];
    const client = forward
      ? ({ forward: jest.fn(async (...args: Parameters<Forward>) => {
          committedAt.push(calls.filter((c) => c.text === 'COMMIT').length);
          return forward(...args);
        }) } as unknown as Gd3InternalClient)
      : undefined;
    const api = new RecommendationsService(
      { databaseUrl: 'postgres://127.0.0.1/unused' } as never,
      { resolve: jest.fn(async () => who) } as never,
      client,
    );
    (api as unknown as { pool: unknown }).pool = pool;
    return { api, calls, client, committedAt };
  }

  const ok = (status: string): Forward => async (_m, _p, _q, _b, who) => ({ status: 200, body: { ok: true, status }, requestId: who.requestId });

  it('the check runs only with CR core and the executor flag', () => {
    expect(policyCheckEnabled({ PTT_META_AGENT_CR_CORE_ENABLED: '1', PTT_META_AGENT_EXECUTOR_ENABLED: '1' })).toBe(true);
    expect(policyCheckEnabled({ PTT_META_AGENT_CR_CORE_ENABLED: '1' })).toBe(false);
    expect(policyCheckEnabled({ PTT_META_AGENT_EXECUTOR_ENABLED: '1' })).toBe(false);
    expect(policyCheckEnabled({})).toBe(false);
  });

  it('after COMMIT, the signed call carries tenant, actor, staff kind and the client scope; the answer adds the status', async () => {
    const { api, calls, client, committedAt } = build(ok('PENDING_APPROVAL'));
    const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_status: 'PENDING_APPROVAL' });
    expect(out).not.toHaveProperty('change_request_policy');
    const forward = (client as unknown as { forward: jest.Mock }).forward;
    expect(forward).toHaveBeenCalledTimes(1);
    const [method, path, query, body, who] = forward.mock.calls[0] as Parameters<Forward>;
    expect([method, path, query, body]).toEqual(['POST', `/change-requests/${out.change_request_id}/policy-check`, {}, {}]);
    expect(who).toMatchObject({ tenant: TENANT_A, actor: USER_A, kind: 'staff', client: '', clientScope: [CLIENT_A1] });
    expect(who.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(committedAt).toEqual([1]);
    expect(calls.at(-1)?.text).toBe('COMMIT');
  });

  it('tenant-wide callers sign the tenant-wide scope; several clients are sorted', async () => {
    const wide = build(ok('PENDING_APPROVAL'), principal({ tenantWide: true, clientIds: [] }));
    await wide.api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(((wide.client as unknown as { forward: jest.Mock }).forward.mock.calls[0][4] as Gd3Identity).clientScope).toBe(TENANT_WIDE_SCOPE);
    const scoped = build(ok('PENDING_APPROVAL'), principal({ clientIds: [CLIENT_A2, CLIENT_A1] }));
    await scoped.api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(((scoped.client as unknown as { forward: jest.Mock }).forward.mock.calls[0][4] as Gd3Identity).clientScope).toEqual(
      [CLIENT_A1, CLIENT_A2].sort(),
    );
  });

  it('REJECTED_BY_POLICY is reported as the CR status; the decision stays recorded', async () => {
    const { api, calls } = build(ok('REJECTED_BY_POLICY'));
    const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(out).toMatchObject({ ok: true, status: 'accepted_manual', change_request_status: 'REJECTED_BY_POLICY' });
    expect(calls.some((c) => c.text === 'ROLLBACK')).toBe(false);
  });

  it('cr_api down, refused or erroring: pending, never a rollback of the decision', async () => {
    const replies: Forward[] = [
      async (_m, _p, _q, _b, who) => ({ status: 502, body: { error: 'gd3_unavailable' }, requestId: who.requestId }),
      async (_m, _p, _q, _b, who) => ({ status: 404, body: { error: 'gd3_executor_disabled' }, requestId: who.requestId }),
      async (_m, _p, _q, _b, who) => ({ status: 403, body: { error: 'role_forbidden' }, requestId: who.requestId }),
      async (_m, _p, _q, _b, who) => ({ status: 200, body: {}, requestId: who.requestId }),
      async () => {
        throw new Error('boom');
      },
    ];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (const reply of replies) {
      const { api, calls } = build(reply);
      const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
      expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_policy: 'pending' });
      expect(out).not.toHaveProperty('change_request_status');
      expect(out.change_request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(calls.filter((c) => c.text === 'COMMIT')).toHaveLength(1);
      expect(calls.some((c) => c.text === 'ROLLBACK')).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(replies.length);
  });

  it('executor flag off, CR core off or a reject: no call and the answer keeps its old shape', async () => {
    delete process.env.PTT_META_AGENT_EXECUTOR_ENABLED;
    const off = build(ok('PENDING_APPROVAL'));
    const out = await off.api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(Object.keys(out).sort()).toEqual(['change_request_id', 'created', 'ok', 'status']);
    expect((off.client as unknown as { forward: jest.Mock }).forward).not.toHaveBeenCalled();

    process.env.PTT_META_AGENT_EXECUTOR_ENABLED = '1';
    delete process.env.PTT_META_AGENT_CR_CORE_ENABLED;
    const noCore = build(ok('PENDING_APPROVAL'));
    expect(await noCore.api.feedback(staff, REC_ID, { decision: 'accept' })).toEqual({ ok: true, status: 'accepted_manual' });
    expect((noCore.client as unknown as { forward: jest.Mock }).forward).not.toHaveBeenCalled();

    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const reject = build(ok('PENDING_APPROVAL'));
    expect(await reject.api.feedback(staff, REC_ID, { decision: 'reject', reason_code: 'khac' })).toEqual({ ok: true, status: 'từ chối' });
    expect((reject.client as unknown as { forward: jest.Mock }).forward).not.toHaveBeenCalled();
  });

  it('default client (real signer): fetch fails -> pending, only loopback is called and the key is never logged', async () => {
    const key = randomBytes(32).toString('hex');
    process.env[GD3_KEY_ENV] = key;
    const urls: string[] = [];
    const headers: Record<string, string>[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      urls.push(String(input));
      headers.push((init?.headers ?? {}) as Record<string, string>);
      throw new Error('connect ECONNREFUSED');
    });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { api } = build();
    const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(out).toMatchObject({ ok: true, status: 'accepted_manual', change_request_policy: 'pending' });
    expect(urls).toEqual([`http://127.0.0.1:5056/api/v1/meta-gd3/change-requests/${out.change_request_id}/policy-check`]);
    expect(Object.keys(headers[0]).some((h) => h.startsWith('x-gd3-'))).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
  });

  it('no signing key: pending without any network call', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { api } = build();
    const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(out).toMatchObject({ change_request_policy: 'pending' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
