import type { ChangeRequestStatus, CampaignWriteAnyStatus, CampaignWriteStatus } from './campaign-writes.types';
import {
  ACTIVE_STATES,
  ALLOWED_TRANSITIONS,
  CHANGE_REQUEST_STATES,
  CHANGE_TYPE_BY_ACTION,
  CR_CORE_FLAG,
  ChangeRequestError,
  IdempotencyConflictError,
  InvalidTransitionError,
  LEGACY_STATUS_MAP,
  ObjectLockedError,
  TERMINAL_STATES,
  canonicalJson,
  checkTransition,
  crCoreEnabled,
  crFingerprint,
} from './change-requests';
import {
  ChangeRequestsRepository,
  CreateChangeRequestInput,
  createChangeRequestInTx,
  findChangeRequestByKey,
  findObjectHolder,
  transitionChangeRequestInTx,
} from './change-requests.repository';

const TA = '00000000-0000-4000-8000-0000000000a1';
const CLIENT = '00000000-0000-4000-8000-00000000c001';
const REC = '00000000-0000-4000-8000-00000000e001';
const CR = '00000000-0000-4000-8000-0000000000c7';
const OTHER_CR = '00000000-0000-4000-8000-0000000000d9';
const ON = (name: string) => (name === CR_CORE_FLAG ? '1' : undefined);
const OFF = () => undefined;

/** Same table as tests/test_meta_agent_gd3_d2_change_requests.py. */
const EXPECTED: Record<string, string[]> = {
  DRAFT: ['POLICY_CHECK'],
  POLICY_CHECK: ['REJECTED_BY_POLICY', 'PENDING_APPROVAL', 'SCHEDULED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  APPROVED: ['SCHEDULED'],
  SCHEDULED: ['ON_HOLD', 'QUEUED', 'CANCELLED'],
  ON_HOLD: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'EXPIRED'],
  QUEUED: ['EXECUTING', 'ON_HOLD', 'CANCELLED'],
  EXECUTING: ['SUCCESS', 'PARTIAL', 'FAILED', 'DRAFT'],
  SUCCESS: ['MONITORING'],
  PARTIAL: ['MONITORING'],
  MONITORING: ['VERIFIED', 'ROLLED_BACK'],
};
const TERMINAL = ['REJECTED_BY_POLICY', 'REJECTED', 'EXPIRED', 'CANCELLED', 'FAILED', 'VERIFIED', 'ROLLED_BACK'];
/** Digest asserted by the Python test for the same input. */
const PY_FINGERPRINT = 'db33779b1f6701ccc4dfde863f8f0b85150f1126b93cd9a6774e3bbc12b85875';
const PY_NUMBER_FINGERPRINT = '44335279801d02842a48447524eba426527bb3ec22dd6eb8fef73792a8f9cd84';

type Call = { text: string; values?: unknown[] };
type Reply = { rows?: unknown[]; rowCount?: number } | Error | undefined;

function fakeClient(reply: (text: string, values?: unknown[]) => Reply = () => undefined) {
  const calls: Call[] = [];
  const client = {
    query: jest.fn(async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      const out = reply(text, values);
      if (out instanceof Error) throw out;
      return { rows: out?.rows ?? [], rowCount: out?.rowCount ?? out?.rows?.length ?? 0 };
    }),
  };
  return { client, calls };
}

const crRow = (over: Record<string, unknown> = {}) => ({
  id: CR, tenant_id: TA, client_id: CLIENT, status: 'DRAFT', idempotency_key: 'k1', source: 'human',
  action: 'increase_budget', object_level: 'campaign', external_object_id: 'cmp-1', recommendation_id: null,
  parent_cr_id: null, ...over,
});

/** A fresh database: no key, every lock free, no legacy row. */
function freshDb(over: { lockHolder?: string; legacy?: string; existing?: unknown; stepFingerprint?: string } = {}) {
  return (text: string, values?: unknown[]): Reply => {
    if (text.includes('FROM campaign_write_requests WHERE tenant_id = $1::uuid AND idempotency_key')) {
      return { rows: over.existing ? [over.existing] : [] };
    }
    if (text.startsWith('INSERT INTO campaign_write_requests')) return { rows: [crRow({ id: values?.[0] })] };
    if (text.includes("status IN ('pending_approval', 'approved')")) return { rows: over.legacy ? [{ id: over.legacy }] : [] };
    if (text.startsWith('INSERT INTO meta_cr_object_locks')) return { rows: over.lockHolder ? [] : [{ cr_id: values?.[3] }] };
    if (text.includes('FROM meta_cr_object_locks')) return { rows: [{ cr_id: over.lockHolder }] };
    if (text.startsWith('INSERT INTO meta_workflow_state')) return { rows: [{ workflow_id: values?.[1] }] };
    if (text.includes('FROM meta_workflow_steps')) {
      return { rows: over.stepFingerprint ? [{ from_state: null, to_state: 'DRAFT', metadata: { fingerprint: over.stepFingerprint } }] : [] };
    }
    return undefined;
  };
}

function input(over: Partial<CreateChangeRequestInput> = {}): CreateChangeRequestInput {
  return {
    tenant_id: TA,
    client_id: CLIENT,
    submitted_by: 'user-1',
    source: 'human',
    idempotency_key: 'k1',
    items: [{ object_level: 'campaign', object_id: 'cmp-1', old_value: 100000, new_value: 120000 }],
    action: 'increase_budget',
    ...over,
  };
}

const first = (calls: Call[]) => calls.map((call) => call.text.split('\n')[0].trim());

describe('GĐ3 D2 ChangeRequest rules (TS twin of ptt_meta/change_requests.py)', () => {
  it('has the 18 states and the full 18x18 transition matrix', () => {
    expect(CHANGE_REQUEST_STATES).toHaveLength(18);
    expect(new Set(CHANGE_REQUEST_STATES).size).toBe(18);
    for (const a of CHANGE_REQUEST_STATES) {
      for (const b of CHANGE_REQUEST_STATES) {
        const allowed = (EXPECTED[a] ?? []).includes(b);
        if (allowed) expect(() => checkTransition(a, b)).not.toThrow();
        else expect(() => checkTransition(a, b)).toThrow(InvalidTransitionError);
      }
    }
    expect(Object.fromEntries(Object.entries(ALLOWED_TRANSITIONS).filter(([, v]) => v.length))).toEqual(EXPECTED);
  });

  it('terminal and active states', () => {
    expect([...TERMINAL_STATES].sort()).toEqual([...TERMINAL].sort());
    expect([...ACTIVE_STATES].sort()).toEqual(CHANGE_REQUEST_STATES.filter((s) => !TERMINAL.includes(s)).sort());
  });

  it('legacy map and change_type map stay inside the existing CHECK values', () => {
    expect(Object.keys(LEGACY_STATUS_MAP).sort()).toEqual(
      ['approved', 'executed', 'execution_failed', 'pending_approval', 'rejected', 'withdrawn'],
    );
    for (const value of Object.values(LEGACY_STATUS_MAP)) expect(CHANGE_REQUEST_STATES).toContain(value);
    expect(new Set(Object.values(CHANGE_TYPE_BY_ACTION))).toEqual(new Set(['daily_budget', 'status', 'name']));
    expect(CHANGE_TYPE_BY_ACTION.pause_review).toBe('status');
  });

  it('types: a legacy status and a GĐ3 state both fit CampaignWriteAnyStatus', () => {
    const legacy: CampaignWriteStatus = 'pending_approval';
    const gd3: ChangeRequestStatus = 'DRAFT';
    const any: CampaignWriteAnyStatus[] = [legacy, gd3];
    expect(any).toEqual(['pending_approval', 'DRAFT']);
  });

  it('reads the flag through agentFlagEnabled, default OFF', () => {
    expect(crCoreEnabled(OFF)).toBe(false);
    expect(crCoreEnabled((n) => (n === CR_CORE_FLAG ? '0' : undefined))).toBe(false);
    expect(crCoreEnabled(ON)).toBe(true);
  });

  it('canonical JSON and fingerprint match Python', () => {
    expect(canonicalJson({ b: [1, null], a: 'Tăng' })).toBe('{"a":"Tăng","b":[1,null]}');
    const fp = crFingerprint({
      client_id: CLIENT,
      source: 'human',
      action: 'increase_budget',
      items: [{ object_level: 'campaign', object_id: 'cmp-1', old_value: { daily_budget: 100000 }, new_value: { daily_budget: 120000 } }],
      recommendation_id: REC,
      precondition: { daily_budget: 100000 },
      diff: { type: 'budget', pct: 20 },
    });
    expect(fp).toBe(PY_FINGERPRINT);
    const a = crFingerprint({ client_id: CLIENT, source: 'human', action: 'x', items: [
      { object_level: 'campaign', object_id: 'a' }, { object_level: 'adset', object_id: 'b' }] });
    const b = crFingerprint({ client_id: CLIENT, source: 'human', action: 'x', items: [
      { object_level: 'adset', object_id: 'b' }, { object_level: 'campaign', object_id: 'a' }] });
    expect(a).toBe(b);
  });

  it('normalizes integer-valued numbers and -0 identically to Python', () => {
    const sample = {
      int: 1,
      float_int: 1.0,
      neg_zero: -0,
      frac: 2.5,
      neg: -3.0,
      neg_frac: -7.25,
      bools: [true, false],
      nested: { arr: [0.0, 10.0, { k: -42.0, v: 0.125 }] },
    };
    expect(canonicalJson(sample)).toBe(
      '{"bools":[true,false],"float_int":1,"frac":2.5,"int":1,"neg":-3,"neg_frac":-7.25,"neg_zero":0,"nested":{"arr":[0,10,{"k":-42,"v":0.125}]}}',
    );
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    const fp = crFingerprint({
      client_id: CLIENT,
      source: 'human',
      action: 'pause_review',
      items: [
        {
          object_level: 'adset',
          object_id: 'ads-1',
          old_value: { budget: 100.0, zero: -0 },
          new_value: { budget: 100, frac: 2.5, neg: -5.0, ok: true },
        },
      ],
      recommendation_id: REC,
      precondition: { n: 1.0 },
      diff: sample,
    });
    expect(fp).toBe(PY_NUMBER_FINGERPRINT);
  });
});

describe('change-requests repository', () => {
  it('refuses with the flag OFF before any SQL', async () => {
    const { client, calls } = fakeClient();
    await expect(createChangeRequestInTx(client, input(), OFF)).rejects.toMatchObject({ code: 'cr_core_disabled' });
    await expect(
      transitionChangeRequestInTx(client, { tenant_id: TA, cr_id: CR, from_state: 'DRAFT', to_state: 'POLICY_CHECK', idempotency_key: 'x' }, OFF),
    ).rejects.toMatchObject({ code: 'cr_core_disabled' });
    expect(calls).toEqual([]);
  });

  it('validates before any SQL', async () => {
    const { client, calls } = fakeClient();
    for (const [over, code] of [
      [{ tenant_id: 'x' }, 'tenant_id_invalid'],
      [{ idempotency_key: '  ' }, 'idempotency_key_required'],
      [{ action: 'create_lookalike' }, 'change_type_unknown'],
      [{ risk_level: 'R9' }, 'risk_level_invalid'],
      [{ items: [] }, 'items_required'],
    ] as const) {
      await expect(createChangeRequestInTx(client, input(over as never), ON)).rejects.toMatchObject({ code });
    }
    expect(calls).toEqual([]);
  });

  it('sets app.tenant_id first, then writes row, items, sorted locks, workflow start with the fingerprint', async () => {
    const { client, calls } = fakeClient(freshDb());
    const out = await createChangeRequestInTx(
      client,
      input({ items: [
        { object_level: 'campaign', object_id: 'cmp-1', old_value: 1, new_value: 2 },
        { object_level: 'adset', object_id: 'ads-2', old_value: 1, new_value: 2 },
      ] }),
      ON,
    );
    expect(out.created).toBe(true);
    expect(calls[0]).toEqual({ text: "SELECT set_config('app.tenant_id', $1, true)", values: [TA] });
    const order = first(calls);
    expect(order).toEqual([
      "SELECT set_config('app.tenant_id', $1, true)",
      expect.stringContaining('SELECT id::text, tenant_id::text, client_id::text, status'),
      'SAVEPOINT cr_insert',
      'INSERT INTO campaign_write_requests (',
      'RELEASE SAVEPOINT cr_insert',
      'INSERT INTO change_request_items (tenant_id, cr_id, object_id, old_value, new_value)',
      'INSERT INTO change_request_items (tenant_id, cr_id, object_id, old_value, new_value)',
      'SELECT id::text FROM campaign_write_requests',
      'INSERT INTO meta_cr_object_locks (tenant_id, object_level, object_id, cr_id)',
      'INSERT INTO meta_cr_object_locks (tenant_id, object_level, object_id, cr_id)',
      'INSERT INTO meta_workflow_state (tenant_id, workflow_id, workflow_type, state)',
      'INSERT INTO meta_workflow_steps',
    ]);
    const insert = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!;
    expect(insert.values?.[5]).toBe('daily_budget');
    expect(insert.values?.[17]).toBe('k1');
    const locks = calls.filter((c) => c.text.startsWith('INSERT INTO meta_cr_object_locks')).map((c) => c.values?.slice(1, 3));
    expect(locks).toEqual([['adset', 'ads-2'], ['campaign', 'cmp-1']]);
    const step = calls.find((c) => c.text.startsWith('INSERT INTO meta_workflow_steps'))!;
    expect(step.values?.[1]).toBe(`cr:${insert.values?.[0]}`);
    expect(JSON.parse(String(step.values?.[8])).fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.some((c) => /meta\.com|graph\.facebook/i.test(c.text))).toBe(false);
  });

  it('adset level takes the parent campaign for external_campaign_id and checks legacy rows on it', async () => {
    const { client, calls } = fakeClient(freshDb());
    await createChangeRequestInTx(client, input({ items: [{ object_level: 'adset', object_id: 'ads-1' }], campaign_id: 'cmp-p' }), ON);
    const insert = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!;
    expect(insert.values?.[4]).toBe('cmp-p');
    const legacy = calls.filter((c) => c.text.includes("status IN ('pending_approval', 'approved')"));
    expect(legacy.map((c) => c.values?.[1])).toEqual(['cmp-p']);

    const blocked = fakeClient(freshDb({ legacy: OTHER_CR }));
    await expect(
      createChangeRequestInTx(blocked.client, input({ items: [{ object_level: 'adset', object_id: 'ads-1' }], campaign_id: 'cmp-p' }), ON),
    ).rejects.toMatchObject({ code: 'object_locked', objectLevel: 'campaign', objectId: 'cmp-p', heldBy: OTHER_CR });
  });

  it('same key and fingerprint returns the existing CR without writing', async () => {
    const fp = crFingerprint({ client_id: CLIENT, source: 'human', action: 'increase_budget', items: input().items });
    const { client, calls } = fakeClient(freshDb({ existing: crRow(), stepFingerprint: fp }));
    const out = await createChangeRequestInTx(client, input(), ON);
    expect(out).toEqual({ change_request: crRow(), created: false });
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('same key with other content is an idempotency conflict', async () => {
    const { client } = fakeClient(freshDb({ existing: crRow(), stepFingerprint: 'other' }));
    await expect(createChangeRequestInTx(client, input(), ON)).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('a unique_violation race on the key re-reads and replays', async () => {
    const fp = crFingerprint({ client_id: CLIENT, source: 'human', action: 'increase_budget', items: input().items });
    let reads = 0;
    const base = freshDb({ stepFingerprint: fp });
    const { client, calls } = fakeClient((text, values) => {
      if (text.includes('AND idempotency_key = $2')) return { rows: reads++ === 0 ? [] : [crRow()] };
      if (text.startsWith('INSERT INTO campaign_write_requests')) {
        return Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'idx_cwr_gd3_tenant_idempotency' });
      }
      return base(text, values);
    });
    const out = await createChangeRequestInTx(client, input(), ON);
    expect(out.created).toBe(false);
    expect(first(calls)).toContain('ROLLBACK TO SAVEPOINT cr_insert');
  });

  it('other unique violations are not swallowed', async () => {
    const { client } = fakeClient((text) =>
      text.startsWith('INSERT INTO campaign_write_requests')
        ? Object.assign(new Error('duplicate pkey'), { code: '23505', constraint: 'campaign_write_requests_pkey' })
        : undefined,
    );
    await expect(createChangeRequestInTx(client, input(), ON)).rejects.toThrow('duplicate pkey');
  });

  it('a held object raises ObjectLockedError with the holder', async () => {
    const { client } = fakeClient(freshDb({ lockHolder: OTHER_CR }));
    await expect(createChangeRequestInTx(client, input(), ON)).rejects.toMatchObject({ code: 'object_locked', heldBy: OTHER_CR });
  });

  it('a pending or approved legacy row on the campaign blocks', async () => {
    const { client, calls } = fakeClient(freshDb({ legacy: OTHER_CR }));
    await expect(createChangeRequestInTx(client, input(), ON)).rejects.toBeInstanceOf(ObjectLockedError);
    expect(calls.some((c) => c.text.startsWith('INSERT INTO meta_cr_object_locks'))).toBe(false);
  });

  describe('transition', () => {
    const t = (over: Record<string, unknown> = {}) => ({
      tenant_id: TA, cr_id: CR, from_state: 'DRAFT' as ChangeRequestStatus,
      to_state: 'POLICY_CHECK' as ChangeRequestStatus, idempotency_key: 't1', ...over,
    });
    const db = (over: { status?: string; prior?: unknown; moved?: boolean } = {}) => (text: string): Reply => {
      if (text.includes('AND id = $2::uuid')) return { rows: [crRow({ status: over.status ?? 'DRAFT' })] };
      if (text.includes('FROM meta_workflow_steps')) return { rows: over.prior ? [over.prior] : [] };
      if (text.startsWith('UPDATE meta_workflow_state')) return { rows: over.moved === false ? [] : [{ workflow_id: 'x' }] };
      if (text.startsWith('UPDATE campaign_write_requests')) return { rows: [{ id: CR }] };
      return undefined;
    };

    it('refuses a disallowed transition before any SQL', async () => {
      const { client, calls } = fakeClient(db());
      await expect(transitionChangeRequestInTx(client, t({ to_state: 'EXECUTING' }), ON)).rejects.toBeInstanceOf(InvalidTransitionError);
      expect(calls).toEqual([]);
    });

    it('moves state, records the step, sets status; a non-terminal target keeps the locks', async () => {
      const { client, calls } = fakeClient(db());
      const out = await transitionChangeRequestInTx(client, t({ actor_id: 'u1' }), ON);
      expect(out.replayed).toBe(false);
      expect(first(calls)[0]).toBe("SELECT set_config('app.tenant_id', $1, true)");
      expect(calls.some((c) => c.text.startsWith('DELETE FROM meta_cr_object_locks'))).toBe(false);
      const step = calls.find((c) => c.text.startsWith('INSERT INTO meta_workflow_steps'))!;
      expect(step.values?.slice(3, 7)).toEqual(['DRAFT', 'POLICY_CHECK', 't1', 'u1']);
    });

    it('every terminal target releases the locks', async () => {
      for (const [from, targets] of Object.entries(EXPECTED)) {
        for (const to of targets.filter((s) => TERMINAL.includes(s))) {
          const { client, calls } = fakeClient(db({ status: from }));
          await transitionChangeRequestInTx(client, t({ from_state: from, to_state: to }), ON);
          expect(calls.some((c) => c.text.startsWith('DELETE FROM meta_cr_object_locks'))).toBe(true);
        }
      }
    });

    it('a replayed key returns without writing; reusing it for another move conflicts', async () => {
      const prior = { from_state: 'DRAFT', to_state: 'POLICY_CHECK' };
      const { client, calls } = fakeClient(db({ status: 'PENDING_APPROVAL', prior }));
      expect((await transitionChangeRequestInTx(client, t(), ON)).replayed).toBe(true);
      expect(calls.some((c) => /^(UPDATE|INSERT|DELETE)/.test(c.text))).toBe(false);
      const other = fakeClient(db({ status: 'POLICY_CHECK', prior }));
      await expect(
        transitionChangeRequestInTx(other.client, t({ from_state: 'POLICY_CHECK', to_state: 'SCHEDULED' }), ON),
      ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    });

    it('a stale from_state is a status conflict', async () => {
      const { client } = fakeClient(db({ moved: false }));
      await expect(transitionChangeRequestInTx(client, t(), ON)).rejects.toMatchObject({ code: 'status_conflict' });
    });
  });

  it('lookups set the tenant first: CR by key, and the holder of an object (GĐ3 lock, else legacy row on a campaign)', async () => {
    const byKey = fakeClient(freshDb({ existing: crRow() }));
    expect(await findChangeRequestByKey(byKey.client, TA, 'k1')).toEqual(crRow());
    expect(byKey.calls[0].values).toEqual([TA]);
    expect(await findObjectHolder(fakeClient(freshDb({ lockHolder: OTHER_CR })).client, TA, 'adset', 's1')).toBe(OTHER_CR);
    expect(await findObjectHolder(fakeClient(freshDb({ legacy: OTHER_CR })).client, TA, 'campaign', 'c1')).toBe(OTHER_CR);
    expect(await findObjectHolder(fakeClient(freshDb({ legacy: OTHER_CR })).client, TA, 'adset', 's1')).toBeNull();
    expect(await findObjectHolder(fakeClient(freshDb({ legacy: OTHER_CR })).client, TA, 'adset', 's1', 'cmp-p')).toBe(OTHER_CR);
  });

  it('the standalone repository commits on success and rolls back on error', async () => {
    const ok = fakeClient(freshDb());
    const pool = { connect: jest.fn(async () => ({ ...ok.client, release: jest.fn() })) };
    await new ChangeRequestsRepository(pool as never, ON).create(input());
    expect(first(ok.calls)[0]).toBe('BEGIN');
    expect(first(ok.calls).at(-1)).toBe('COMMIT');

    const bad = fakeClient(freshDb({ lockHolder: OTHER_CR }));
    const pool2 = { connect: jest.fn(async () => ({ ...bad.client, release: jest.fn() })) };
    await expect(new ChangeRequestsRepository(pool2 as never, ON).create(input())).rejects.toBeInstanceOf(ChangeRequestError);
    expect(first(bad.calls).at(-1)).toBe('ROLLBACK');
    expect(first(bad.calls)).not.toContain('COMMIT');

    const off = { connect: jest.fn() };
    await expect(new ChangeRequestsRepository(off as never, OFF).create(input())).rejects.toMatchObject({ code: 'cr_core_disabled' });
    expect(off.connect).not.toHaveBeenCalled();
  });
});
