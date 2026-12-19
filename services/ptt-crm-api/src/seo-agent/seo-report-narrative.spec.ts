import { BudgetCap, evaluateBudget } from '../automation-engine/budget-guard.util';
import { emptySnapshot, simulatedSnapshot } from './seo-monthly-report.fixtures';
import { snapshotHash } from './seo-monthly-report.util';
import { SeoReportNarrativeService, buildNarrativePrompt, promptSnapshot } from './seo-report-narrative.service';
import { NarrativeItem } from './seo-monthly-report.repository';

const GOOD = {
  summary_lines: ['Tháng này có nhiều lượt nhấp từ Google.'],
  cwv_comments: ['Trang sản phẩm chậm.'],
  kpi_targets: [{ kpi_no: 7, target: 9999 }],
  plan: [{ task: 'Sửa tiêu đề', kpi_affected: 'Lượt nhấp', target: 'Tăng 20%', owner: 'PTT', due_date: '2026-12-10', priority: 'P1', status: 'Chưa bắt đầu', note: '' }],
  client_support: ['Gửi ảnh sản phẩm.'],
  pdf: { done: ['Kiểm tra website.'], next: ['Sửa tiêu đề.'], conclusions: { gsc: 'Khách đến từ Google ổn định.' } },
};

function caps(): BudgetCap[] {
  const base = { provider: 'openai' as const, dailyCapUsd: 5, monthlyCapUsd: 50, active: true };
  return [{ ...base, scope: 'global', scopeId: null }, { ...base, scope: 'customer', scopeId: '5' }];
}

function build(opts: { caps?: BudgetCap[]; pending?: boolean; body?: unknown; status?: number; env?: Record<string, string>; raceCreated?: boolean } = {}) {
  const inserted: Array<Record<string, any>> = [];
  const pendingItem: NarrativeItem = { id: 'p1', status: 'pending', version: 3, clientId: null, payload: {}, createdAt: '', decidedBy: null, decidedAt: null, decisionNote: null };
  const repo: any = {
    listNarratives: jest.fn(async () => (opts.pending ? [pendingItem] : [])),
    insertDraft: jest.fn(async (input: Record<string, any>) => {
      inserted.push(input);
      return opts.raceCreated === false ? { created: false, id: 'p2', version: 1 } : { created: true, id: 'n1', version: 1 };
    }),
  };
  const agent: any = { listBudgetCaps: jest.fn(async () => (opts.caps ?? []).map((c) => ({ scope: c.scope, scope_id: c.scopeId, provider: c.provider, daily_cap_usd: c.dailyCapUsd, monthly_cap_usd: c.monthlyCapUsd, active: c.active }))), approvalTtlHours: jest.fn(async () => 48) };
  const link: any = {
    reserve: jest.fn(async (input: { caps: BudgetCap[]; costUsd: number; customerId: string | null; provider: any }) => {
      const decision = evaluateBudget({ provider: input.provider, costUsd: input.costUsd, customerId: input.customerId, projectId: null, caps: input.caps, spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: { dailyUsd: 0, monthlyUsd: 0 }, project: null } });
      return decision.allow ? { allow: true, warn: false, ledgerId: 'L1' } : { allow: false, warn: false, ledgerId: null, reason: decision.reason };
    }),
    settle: jest.fn(async () => undefined),
    release: jest.fn(async () => undefined),
  };
  const http = jest.fn(async () => ({
    status: opts.status ?? 200,
    headers: {},
    body: typeof opts.body === 'string' ? opts.body : JSON.stringify({ choices: [{ message: { content: JSON.stringify(opts.body ?? GOOD) } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }),
  }));
  const service = new SeoReportNarrativeService(repo, agent, link);
  service.http = http as any;
  service.env = opts.env ?? { SEO_OPENAI_API_KEY: 'sk-test-key-not-real' };
  return { service, repo, agent, link, http, inserted };
}

const run = (service: SeoReportNarrativeService, snapshot = simulatedSnapshot()) =>
  service.generate({ customerId: '5', clientId: 'c1', customerName: 'Khách', snapshot, actor: 'staff@ptt.vn' });

describe('narrative: no money, no call', () => {
  it('answers waiting_budget and makes no HTTP call when no cap exists', async () => {
    const t = build({ caps: [] });
    const result = await run(t.service);
    expect(result).toEqual({ status: 'waiting_budget', reason: 'unconfigured' });
    expect(t.http).not.toHaveBeenCalled();
    expect(t.inserted).toHaveLength(0);
    expect(t.link.reserve).toHaveBeenCalledTimes(1);
  });

  it('is waiting_budget when only the global cap exists (customer cap missing)', async () => {
    const t = build({ caps: [caps()[0]] });
    expect((await run(t.service)).status).toBe('waiting_budget');
    expect(t.http).not.toHaveBeenCalled();
  });

  it('is waiting_budget when the daily cap is already used up', async () => {
    const t = build({ caps: caps().map((c) => ({ ...c, dailyCapUsd: 0.000001 })) });
    expect(await run(t.service)).toMatchObject({ status: 'waiting_budget', reason: 'daily' });
    expect(t.http).not.toHaveBeenCalled();
  });

  it('never creates or changes a budget cap', async () => {
    const t = build({ caps: [] });
    await run(t.service);
    expect(Object.keys(t.agent)).toEqual(['listBudgetCaps', 'approvalTtlHours']);
  });

  it('is provider_not_configured without a key and does not reserve money or call', async () => {
    const t = build({ caps: caps(), env: {} });
    expect(await run(t.service)).toEqual({ status: 'provider_not_configured' });
    expect(t.http).not.toHaveBeenCalled();
    expect(t.link.reserve).not.toHaveBeenCalled();
  });

  it('does nothing for a month without any data', async () => {
    const t = build({ caps: caps() });
    expect(await run(t.service, emptySnapshot())).toEqual({ status: 'no_data' });
    expect(t.http).not.toHaveBeenCalled();
    expect(t.link.reserve).not.toHaveBeenCalled();
  });

  it('returns the existing pending draft and spends nothing', async () => {
    const t = build({ caps: caps(), pending: true });
    expect(await run(t.service)).toEqual({ status: 'pending_exists', itemId: 'p1', version: 3 });
    expect(t.http).not.toHaveBeenCalled();
    expect(t.link.reserve).not.toHaveBeenCalled();
  });
});

describe('narrative: draft creation', () => {
  it('stores the snapshot hash, the verified-number check and the sections, and settles the real cost', async () => {
    const t = build({ caps: caps() });
    const snapshot = simulatedSnapshot();
    const result = await run(t.service, snapshot);
    expect(result).toMatchObject({ status: 'created', itemId: 'n1', version: 1 });
    expect(t.http).toHaveBeenCalledTimes(1);
    const input = t.inserted[0];
    expect(input.payload.snapshot_hash).toBe(snapshotHash(snapshot));
    expect(input.payload.source).toBe('ai');
    expect(input.payload.sections.plan[0].task).toBe('Sửa tiêu đề');
    expect(input.month).toBe('2026-11');
    expect(t.link.settle).toHaveBeenCalledWith('L1', expect.any(Number));
    const settled = (t.link.settle.mock.calls[0] as unknown as [string, number])[1];
    expect(settled).toBeCloseTo((1000 / 1000) * 0.00015 + (500 / 1000) * 0.0006, 6);
  });

  it('marks numbers that are not in the snapshot as unverified_numbers, ignoring proposed targets', async () => {
    const body = { ...GOOD, summary_lines: ['Tăng 98765 lượt nhấp.', 'Đạt 12,5% CTR.'] };
    const t = build({ caps: caps(), body });
    const result = await run(t.service);
    expect(result).toMatchObject({ status: 'created' });
    expect((result as { unverifiedNumbers: string[] }).unverifiedNumbers.sort()).toEqual(['12,5', '98765']);
    expect(t.inserted[0].payload.unverified_numbers.sort()).toEqual(['12,5', '98765']);
  });

  it('a clean narrative has no unverified numbers', async () => {
    const t = build({ caps: caps() });
    const result = await run(t.service);
    expect((result as { unverifiedNumbers: string[] }).unverifiedNumbers).toEqual([]);
  });

  it('sends only the JSON snapshot to the model, no ids or secrets', async () => {
    const t = build({ caps: caps() });
    const snapshot = simulatedSnapshot();
    await run(t.service, snapshot);
    const call = t.http.mock.calls[0] as unknown as [{ url: string; headers: Record<string, string>; body: string }];
    const request = call[0];
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(request.body);
    expect(body.messages).toHaveLength(2);
    const user = body.messages[1].content as string;
    expect(JSON.parse(user.slice(user.indexOf('{')))).toEqual(JSON.parse(JSON.stringify(promptSnapshot(snapshot))));
    expect(body.messages[0].content).not.toContain('sk-test');
    expect(user).not.toContain('sk-test');
    expect(JSON.stringify(body)).not.toContain('sk-test-key-not-real');
    expect(buildNarrativePrompt(snapshot).system).toContain('Chỉ dùng các con số có trong JSON');
  });

  it('invalid JSON from the model is a failure and no draft is saved', async () => {
    const t = build({ caps: caps(), body: 'not json at all' });
    // body string is returned raw, so the outer response itself is not JSON.
    expect((await run(t.service)).status).toBe('failed');
    expect(t.inserted).toHaveLength(0);
    expect(t.link.release).toHaveBeenCalled();
  });

  it('valid response but content that is not JSON is invalid_json and the cost stays booked', async () => {
    const t = build({ caps: caps() });
    t.http.mockResolvedValueOnce({ status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'xin chào' } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) });
    expect(await run(t.service)).toEqual({ status: 'failed', error: 'invalid_json' });
    expect(t.inserted).toHaveLength(0);
    expect(t.link.settle).toHaveBeenCalled();
    expect(t.link.release).not.toHaveBeenCalled();
  });

  it('an HTTP error releases the reservation and saves nothing', async () => {
    const t = build({ caps: caps(), status: 429, body: '{}' });
    expect(await run(t.service)).toEqual({ status: 'failed', error: 'llm_http_429' });
    expect(t.link.release).toHaveBeenCalledWith('L1');
    expect(t.inserted).toHaveLength(0);
  });

  it('a draft that appeared while the model was thinking wins, no second pending draft', async () => {
    const t = build({ caps: caps(), raceCreated: false });
    expect(await run(t.service)).toEqual({ status: 'pending_exists', itemId: 'p2', version: 1 });
  });

  it('the item expires after the approval ttl', async () => {
    const t = build({ caps: caps() });
    const before = Date.now();
    await run(t.service);
    const expires = (t.inserted[0].expiresAt as Date).getTime();
    expect(expires - before).toBeGreaterThanOrEqual(47.9 * 3600_000);
    expect(expires - before).toBeLessThanOrEqual(48.1 * 3600_000);
  });
});
