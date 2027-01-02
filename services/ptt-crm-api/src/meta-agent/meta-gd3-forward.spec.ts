import { readMetaTenantScope, metaTenantClause, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import { GD3_GENERATION_TIMEOUT_MS, GD3_TIMEOUT_MS, forwardGd3, gd3TimeoutMs } from './meta-gd3-forward';
import type { Gd3Identity } from './meta-gd3-signature';

const ITEM = '/content-generation/items/a1c10000-0000-4000-8000-00000000e301';
const who: Gd3Identity = {
  tenant: 'a1c10000-0000-4000-8000-00000000000a',
  client: '',
  clientScope: '*',
  actor: 'editor',
  kind: 'staff',
  requestId: 'req-00000001',
};

describe('forwardGd3 timeout', () => {
  const realFetch = global.fetch;
  const savedKey = process.env.PTT_META_GD3_API_SIGNING_KEY;
  let fetchMock: jest.Mock;
  let timeout: jest.SpyInstance;

  beforeEach(() => {
    process.env.PTT_META_GD3_API_SIGNING_KEY = 'fake-gd3-signing-key-for-tests';
    fetchMock = jest.fn(async () => ({ status: 200, text: async () => '{"ok":true}' }));
    global.fetch = fetchMock as unknown as typeof fetch;
    timeout = jest.spyOn(AbortSignal, 'timeout');
  });

  afterEach(() => {
    global.fetch = realFetch;
    timeout.mockRestore();
    if (savedKey === undefined) delete process.env.PTT_META_GD3_API_SIGNING_KEY;
    else process.env.PTT_META_GD3_API_SIGNING_KEY = savedKey;
  });

  it.each(['caption', 'reels', 'variants'])('waits longer for %s generation', async (action) => {
    await forwardGd3('POST', `${ITEM}/${action}`, {}, {}, who);
    expect(timeout).toHaveBeenCalledWith(GD3_GENERATION_TIMEOUT_MS);
    expect(GD3_GENERATION_TIMEOUT_MS).toBeGreaterThanOrEqual(105_000);
  });

  it.each([
    ['GET', ITEM],
    ['GET', '/content-generation/items'],
    ['POST', '/content-generation/briefs'],
    ['POST', `${ITEM}/draft`],
    ['POST', `${ITEM}/verify`],
    ['POST', `${ITEM}/caption/extra`],
    ['POST', '/change-requests/x/approve'],
    ['POST', '/content-assets/jobs'],
  ] as const)('keeps 15s for %s %s', async (method, path) => {
    expect(gd3TimeoutMs(method, path)).toBe(15_000);
    await forwardGd3(method, path, {}, {}, who);
    expect(timeout).toHaveBeenCalledWith(GD3_TIMEOUT_MS);
  });

  it('passes a generation_in_progress conflict through', async () => {
    fetchMock.mockResolvedValue({ status: 409, text: async () => '{"error":"generation_in_progress"}' });
    const reply = await forwardGd3('POST', `${ITEM}/caption`, {}, {}, who);
    expect([reply.status, reply.body]).toEqual([409, { error: 'generation_in_progress' }]);
  });

  it('answers gd3_unavailable on timeout and does not retry', async () => {
    timeout.mockImplementation(() => AbortSignal.abort());
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      return { status: 200, text: async () => '{}' };
    });
    const reply = await forwardGd3('POST', `${ITEM}/caption`, {}, {}, who);
    expect([reply.status, reply.body]).toEqual([502, { error: 'gd3_unavailable' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PTT_META_AGENT_TENANT_RLS_ENABLED in Nest', () => {
  const on = { PTT_META_AGENT_TENANT_RLS_ENABLED: '1' };

  it('is off unless the environment sets it', () => {
    expect(readMetaTenantScope({}).enabled).toBe(false);
  });

  it('matches nothing outside a tenant session when on', () => {
    expect(metaTenantClause(readMetaTenantScope(on), 'tenant_id', 1).text).toBe('FALSE');
    const scoped = runWithMetaTenant(who.tenant, () => readMetaTenantScope(on));
    expect(metaTenantClause(scoped, 'tenant_id', 1).values).toEqual([who.tenant]);
  });
});
