import { ConflictException } from '@nestjs/common';
import {
  RecommendationsService,
  recommendationCampaignId,
  recommendationObjectLevel,
  recommendationPrecondition,
} from './recommendations.service';
import { REC_ID, TENANT_A, USER_A, CLIENT_A1, fakePool, principal, staffJwt, type Handler } from './meta-agent-testkit-spec';

/** GĐ3 D2: accepting a recommendation also drafts a ChangeRequest, only with PTT_META_AGENT_CR_CORE_ENABLED. */
const FLAGS = [
  'PTT_META_AGENT_RECOMMENDATIONS_ENABLED',
  'PTT_META_AGENT_TENANT_RLS_ENABLED',
  'PTT_META_AGENT_CR_CORE_ENABLED',
  'PTT_META_AGENT_AUDIT_LOG_ENABLED',
] as const;
const OTHER_CR = '00000000-0000-4000-8000-0000000000d9';

type Rec = { type: string; playbook_code: string; risk_level: string; action: unknown; evidence?: unknown };
const BUDGET: Rec = {
  type: 'increase_budget',
  playbook_code: 'FR-6.1',
  risk_level: 'chua_cau_hinh',
  action: { old: 100000, new: 120000, children: [] },
  evidence: {},
};

function handler(over: { rec?: Partial<Rec>; lockHolder?: string; legacyHolder?: string } = {}): Handler {
  const rec = { ...BUDGET, ...over.rec };
  return (text, values) => {
    if (text.includes('FOR UPDATE')) return { rows: [{ status: 'chờ duyệt', expired: false }] };
    if (text.includes('to_regclass')) return { rows: [{ t: null }] };
    if (text.startsWith('UPDATE meta_recommendations')) return { rows: [], rowCount: 1 };
    if (text.includes('FROM meta_recommendations WHERE id')) {
      return { rows: [{ client_id: CLIENT_A1, ad_account_id: 'act_1', object_id: 'obj-1', ...rec }] };
    }
    if (text.startsWith('INSERT INTO campaign_write_requests')) return { rows: [{ id: values?.[0], status: 'DRAFT' }] };
    if (text.includes("status IN ('pending_approval', 'approved')")) {
      return { rows: over.legacyHolder ? [{ id: over.legacyHolder }] : [] };
    }
    if (text.startsWith('INSERT INTO meta_cr_object_locks')) return { rows: over.lockHolder ? [] : [{ cr_id: values?.[3] }] };
    if (text.includes('FROM meta_cr_object_locks')) return { rows: [{ cr_id: over.lockHolder }] };
    if (text.startsWith('INSERT INTO meta_workflow_state')) return { rows: [{ workflow_id: values?.[1] }] };
    return { rows: [], rowCount: 1 };
  };
}

describe('recommendation feedback -> DRAFT ChangeRequest (GĐ3 D2)', () => {
  const saved: Record<string, string | undefined> = {};
  const staff = staffJwt(USER_A);

  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    process.env.PTT_META_AGENT_RECOMMENDATIONS_ENABLED = '1';
    process.env.PTT_META_AGENT_TENANT_RLS_ENABLED = '0';
    delete process.env.PTT_META_AGENT_CR_CORE_ENABLED;
    delete process.env.PTT_META_AGENT_AUDIT_LOG_ENABLED;
  });

  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function build(h: Handler = handler()) {
    const { pool, calls } = fakePool(h);
    const api = new RecommendationsService(
      { databaseUrl: 'postgres://127.0.0.1/unused' } as never,
      { resolve: jest.fn(async () => principal()) } as never,
    );
    (api as unknown as { pool: unknown }).pool = pool;
    return { api, calls };
  }

  /** The exact statements feedback ran before D2, plus the app.tenant_id of S2-4 (strict meta_recommendations policy). */
  const LEGACY_ACCEPT = [
    'BEGIN',
    "SELECT set_config('app.tenant_id', $1, true)",
    'SELECT status, (expires_at <= now()) AS expired',
    "SELECT to_regclass('public.meta_policy_evaluations') AS t",
    'UPDATE meta_recommendations SET status = $3',
    'INSERT INTO meta_recommendation_feedback',
    'COMMIT',
  ];
  const lines = (calls: { text: string }[]) => calls.map((c) => c.text.split('\n')[0].trim());

  it('flag OFF (unset or 0): same SQL and same response as before D2 for every decision', async () => {
    for (const value of [undefined, '0', 'false']) {
      if (value === undefined) delete process.env.PTT_META_AGENT_CR_CORE_ENABLED;
      else process.env.PTT_META_AGENT_CR_CORE_ENABLED = value;
      for (const decision of ['accept', 'edit_accept']) {
        const { api, calls } = build();
        expect(await api.feedback(staff, REC_ID, { decision })).toEqual({ ok: true, status: 'accepted_manual' });
        expect(lines(calls)).toEqual(LEGACY_ACCEPT);
        expect(calls.some((c) => /campaign_write_requests|meta_cr_object_locks|meta_workflow|app\.meta_tenant_rls/.test(c.text))).toBe(false);
      }
    }
  });

  it('flag ON, accept: same transaction keeps accepted_manual and drafts one CR keyed rec:<id>', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const { api, calls } = build();
    const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
    expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true });
    expect(out.change_request_id).toMatch(/^[0-9a-f-]{36}$/);
    const order = lines(calls);
    expect(order.slice(0, 5)).toEqual(LEGACY_ACCEPT.slice(0, 5));
    expect(order[0]).toBe('BEGIN');
    expect(order.at(-1)).toBe('COMMIT');
    expect(order.filter((l) => l === 'BEGIN')).toHaveLength(1);
    const setTenant = calls.findIndex((c) => c.text.includes("set_config('app.tenant_id'"));
    const firstGd3 = calls.findIndex((c) => /campaign_write_requests|meta_cr_object_locks|meta_workflow/.test(c.text));
    expect(setTenant).toBeGreaterThan(-1);
    expect(setTenant).toBeLessThan(firstGd3);
    expect(calls[setTenant].values).toEqual([TENANT_A]);
    const insert = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!;
    const v = insert.values!;
    expect(v[8]).toBe(USER_A); // submitted_by
    expect(v[9]).toBe('campaign'); // object_level
    expect(v[11]).toBe('increase_budget'); // action
    expect(v[12]).toBe('human'); // source
    expect(v[13]).toBe(REC_ID.toLowerCase()); // recommendation_id
    expect(v[14]).toBeNull(); // risk chua_cau_hinh -> null
    expect(v[17]).toBe(`rec:${REC_ID}`);
    expect(v[18]).toBe('{"daily_budget":100000}'); // precondition = {field: old} (GĐ3 D8)
    const items = calls.filter((c) => c.text.startsWith('INSERT INTO change_request_items'));
    expect(items).toHaveLength(1);
    expect(items[0].values?.slice(2)).toEqual(['obj-1', '100000', '120000']);
  });

  it('flag ON: R2/R3/R4 risk is kept; PB-02 pause_adset is adset level; edit_accept uses the stored action', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const { api, calls } = build(
      handler({ rec: { type: 'pause_adset', playbook_code: 'PB-02', risk_level: 'R2', action: { old: 'active', new: 'pause' } } }),
    );
    await api.feedback(staff, REC_ID, { decision: 'edit_accept', action: { new: 'hacked' } } as never);
    const v = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!.values!;
    expect(v[9]).toBe('adset');
    expect(v[5]).toBe('status');
    expect(v[14]).toBe('R2');
    expect(JSON.stringify(v)).not.toContain('hacked');
    expect(v[19]).toBe('{"new":"pause","old":"active"}'); // diff = stored action
    expect(v[18]).toBe('{"status":"active"}'); // precondition = {field: old} (GĐ3 D8)
  });

  it('GĐ3 D8: precondition is {field: old}, null without an old value or a known action', () => {
    expect(recommendationPrecondition('increase_budget', 100000)).toEqual({ daily_budget: 100000 });
    expect(recommendationPrecondition('pause_adset', 'active')).toEqual({ status: 'active' });
    expect(recommendationPrecondition('increase_budget', null)).toBeNull();
    expect(recommendationPrecondition('increase_budget', undefined)).toBeNull();
    expect(recommendationPrecondition('allocate_budget', 5)).toBeNull();
  });

  it('flag ON: reject and postpone never draft a CR', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    for (const body of [{ decision: 'reject', reason_code: 'x' }, { decision: 'postpone' }]) {
      const { api, calls } = build();
      const out = await api.feedback(staff, REC_ID, body);
      expect(Object.keys(out).sort()).toEqual(['ok', 'status']);
      expect(calls.some((c) => /campaign_write_requests|app\.meta_tenant_rls/.test(c.text))).toBe(false);
    }
  });

  it('flag ON: unknown object level (PB-04 allocate_budget) is skipped, accepted_manual still recorded', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const { api, calls } = build(handler({ rec: { type: 'allocate_budget', playbook_code: 'PB-04' } }));
    expect(await api.feedback(staff, REC_ID, { decision: 'accept' })).toEqual({
      ok: true,
      status: 'accepted_manual',
      change_request_skipped: 'object_level_unknown',
    });
    expect(calls.some((c) => /campaign_write_requests|meta_cr_object_locks/.test(c.text))).toBe(false);
    expect(lines(calls).at(-1)).toBe('COMMIT');
  });

  it('flag ON: a locked object rolls back the whole decision with 409 object_locked and the holder', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    const { api, calls } = build(handler({ lockHolder: OTHER_CR }));
    const err = await api.feedback(staff, REC_ID, { decision: 'accept' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toEqual({ error: 'object_locked', cr_id: OTHER_CR });
    expect(lines(calls).at(-1)).toBe('ROLLBACK');
    expect(lines(calls)).not.toContain('COMMIT');
  });

  it('object level mapping (proposal)', () => {
    expect(recommendationObjectLevel('pause_adset', 'PB-02')).toBe('adset');
    expect(recommendationObjectLevel('pause_review', 'PB-13')).toBe('adset');
    expect(recommendationObjectLevel('other', 'PB-13')).toBe('adset');
    expect(recommendationObjectLevel('pause_ad', 'PB-03')).toBe('ad');
    expect(recommendationObjectLevel('budget', 'FR-6.1')).toBe('campaign');
    expect(recommendationObjectLevel('decrease_budget', 'FR-6.1')).toBe('campaign');
    expect(recommendationObjectLevel('allocate_budget', 'PB-04')).toBeNull();
    expect(recommendationObjectLevel('something', 'PB-99')).toBeNull();
  });

  it('PB-13 pause_review: flag ON drafts adset status CR for accept and edit_accept; flag OFF stays accepted_manual', async () => {
    const pb13: Partial<Rec> = {
      type: 'pause_review',
      playbook_code: 'PB-13',
      risk_level: 'R2',
      action: { code: 'pause_adset', playbook_code: 'PB-13' },
    };
    delete process.env.PTT_META_AGENT_CR_CORE_ENABLED;
    const off = build(handler({ rec: pb13 }));
    expect(await off.api.feedback(staff, REC_ID, { decision: 'accept' })).toEqual({ ok: true, status: 'accepted_manual' });
    expect(lines(off.calls)).toEqual(LEGACY_ACCEPT);

    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    for (const decision of ['accept', 'edit_accept'] as const) {
      const { api, calls } = build(handler({ rec: pb13 }));
      const out = await api.feedback(staff, REC_ID, { decision });
      expect(out).toMatchObject({ ok: true, status: 'accepted_manual', created: true });
      const insert = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!;
      const v = insert.values!;
      expect(v[5]).toBe('status'); // change_type
      expect(v[9]).toBe('adset'); // object_level
      expect(v[11]).toBe('pause_review'); // action
      expect(v[14]).toBe('R2'); // risk_level
      expect(v[17]).toBe(`rec:${REC_ID}`); // idempotency_key
    }
  });

  it('adset recommendation with parent campaign in action or evidence saves external_campaign_id and checks legacy rows', async () => {
    process.env.PTT_META_AGENT_CR_CORE_ENABLED = '1';
    expect(recommendationCampaignId({ campaign_id: ' cmp-a ' }, {})).toBe('cmp-a');
    expect(recommendationCampaignId({}, { external_campaign_id: 'cmp-e' })).toBe('cmp-e');
    expect(recommendationCampaignId({ campaign_id: '   ' }, { campaign_id: 123 })).toBeNull();

    for (const rec of [
      { type: 'pause_adset', playbook_code: 'PB-02', action: { old: 'ACTIVE', new: 'PAUSED', campaign_id: 'cmp-parent-1' } },
      { type: 'pause_review', playbook_code: 'PB-13', action: { code: 'pause_adset' }, evidence: { external_campaign_id: 'cmp-parent-2' } },
    ]) {
      const { api, calls } = build(handler({ rec }));
      const out = await api.feedback(staff, REC_ID, { decision: 'accept' });
      expect(out.created).toBe(true);
      const insert = calls.find((c) => c.text.startsWith('INSERT INTO campaign_write_requests'))!;
      const expected = rec.action && 'campaign_id' in rec.action ? 'cmp-parent-1' : 'cmp-parent-2';
      expect(insert.values?.[4]).toBe(expected); // external_campaign_id
      const legacy = calls.filter((c) => c.text.includes("status IN ('pending_approval', 'approved')"));
      expect(legacy.map((c) => c.values?.[1])).toEqual([expected]);
    }

    const blocked = build(
      handler({
        rec: { type: 'pause_adset', playbook_code: 'PB-02', action: { campaign_id: 'cmp-legacy' } },
        legacyHolder: OTHER_CR,
      }),
    );
    const err = await blocked.api.feedback(staff, REC_ID, { decision: 'accept' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toEqual({ error: 'object_locked', cr_id: OTHER_CR });
    expect(lines(blocked.calls).at(-1)).toBe('ROLLBACK');
  });
});
