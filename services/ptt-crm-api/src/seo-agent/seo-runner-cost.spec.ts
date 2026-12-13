import { SeoAgentNodeRunner } from './seo-agent-node.runner';
import { SEO_ESTIMATE_USD } from './seo-providers';

const siteId = '11111111-1111-4111-8111-111111111111';

function runner(hooks: {
  reserve: jest.Mock;
  release: jest.Mock;
  recordFinal: jest.Mock;
}) {
  const seo = {
    loadStore: async () => ({
      site: {
        id: siteId,
        domain: 'pttstore.com',
        base_url: 'https://pttstore.com',
        brand_names: ['PTT'],
        brand_domains: ['pttstore.com'],
        competitors: [],
        owner_authorized: true,
        max_urls: 20,
        project_name: 'PTT',
      },
      seeds: [{ keyword: 'spa da nang' }],
    }),
    approvalTtlHours: async () => 48,
    nextRef: async () => 1,
    openAlertExists: async () => false,
  };
  const engine = { listCaps: async () => [] };
  const results = { persist: jest.fn() };
  const links = {
    reserve: hooks.reserve,
    release: hooks.release,
    recordFinal: hooks.recordFinal,
    settle: jest.fn(),
    alertExists: async () => false,
    insertLinkedItem: async () => ({ itemId: 'item-1', approvalId: null }),
  };
  const built = new SeoAgentNodeRunner(seo as never, engine as never, results as never, links as never);
  built.env = {
    SEO_DATAFORSEO_LOGIN: 'login',
    SEO_DATAFORSEO_PASSWORD: 'secret',
    SEO_OPENAI_API_KEY: 'openai-key',
  };
  return built;
}

function request(estimated: number | null) {
  return {
    nodeType: 'seo_keyword_research',
    nodeKey: 'keywords',
    config: { site_id: siteId, ...(estimated == null ? {} : { estimated_cost_usd: estimated }) },
    timeoutMs: 1000,
    execution: {
      id: '22222222-2222-4222-8222-222222222222',
      customer_id: '42',
      project_id: null,
      client_id: null,
      context_json: { site_id: siteId },
    },
  };
}

describe('runner cost ledger', () => {
  it('reserves the provider estimate when the config estimate is zero or missing', async () => {
    const reserved: Array<{ provider: string; costUsd: number }> = [];
    const reserve = jest.fn(async (input: { provider: string; costUsd: number }) => {
      reserved.push({ provider: input.provider, costUsd: input.costUsd });
      return { allow: true, warn: false, ledgerId: 'ledger-1' };
    });
    const built = runner({ reserve, release: jest.fn(), recordFinal: jest.fn() });
    built.http = async () => ({ status: 200, headers: {}, body: JSON.stringify({ tasks: [{ result: [{ keyword: 'spa da nang', search_volume: 10 }] }], data: [{ embedding: [1, 0] }] }) });
    await built.run(request(0));
    await built.run(request(null));
    const upfront = reserved.filter((row) => row.provider === 'dataforseo' && row.costUsd === SEO_ESTIMATE_USD.dataforseo);
    expect(upfront).toEqual([
      { provider: 'dataforseo', costUsd: SEO_ESTIMATE_USD.dataforseo },
      { provider: 'dataforseo', costUsd: SEO_ESTIMATE_USD.dataforseo },
    ]);
  });

  it('records a spent cost before releasing the reserve when the node errors', async () => {
    const order: string[] = [];
    const recordFinal = jest.fn(async (input: { provider: string; costUsd: number }) => {
      order.push(`final:${input.provider}:${input.costUsd}`);
    });
    const release = jest.fn(async () => { order.push('release'); });
    const reserve = jest.fn(async () => ({ allow: true, warn: false, ledgerId: 'ledger-1' }));
    const built = runner({ reserve, release, recordFinal });
    built.http = async (req) => {
      if (req.url.includes('embeddings')) return { status: 500, headers: {}, body: '' };
      if (req.url.includes('bulk_keyword_difficulty')) return { status: 400, headers: {}, body: '' };
      return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ cost: 0.004, result: [{ keyword: 'spa da nang', search_volume: 10 }] }] }) };
    };
    const result = await built.run(request(0.01));
    expect(result.status).toBe('error');
    expect(recordFinal).toHaveBeenCalledWith(expect.objectContaining({ provider: 'dataforseo', costUsd: 0.004 }));
    expect(order[0]).toBe('final:dataforseo:0.004');
    expect(order).toContain('release');
    expect(order.indexOf('release')).toBeGreaterThan(0);
  });

  it('releases the reserve when recording the spent cost throws', async () => {
    const release = jest.fn(async () => undefined);
    const built = runner({
      reserve: jest.fn(async () => ({ allow: true, warn: false, ledgerId: 'ledger-1' })),
      release,
      recordFinal: jest.fn(async () => { throw new Error('ledger down'); }),
    });
    built.http = async (req) => {
      if (req.url.includes('embeddings')) return { status: 500, headers: {}, body: '' };
      if (req.url.includes('bulk_keyword_difficulty')) return { status: 400, headers: {}, body: '' };
      return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ cost: 0.004, result: [{ keyword: 'spa da nang', search_volume: 10 }] }] }) };
    };
    await expect(built.run(request(0.01))).rejects.toThrow('ledger down');
    expect(release).toHaveBeenCalled();
  });
});
