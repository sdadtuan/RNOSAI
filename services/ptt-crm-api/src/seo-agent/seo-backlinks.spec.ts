import { domainRankLabel, parseBacklinkSummary } from './seo-backlinks.provider';
import { SeoBacklinksService } from './seo-backlinks.service';

describe('GĐ2-B backlinks', () => {
  it('keeps missing summary fields null and never labels DataForSEO as DR', () => {
    const full = parseBacklinkSummary(JSON.stringify({
      tasks: [{ cost: 0.02, result: [{ backlinks: 12, referring_domains: 4, referring_domains_nofollow: 1, rank: 37 }] }],
    }));
    expect(full.backlinks).toBe(12);
    expect(full.referringDomainsDofollow).toBe(3);
    expect(full.domainRank).toBe(37);
    const missing = parseBacklinkSummary(JSON.stringify({ tasks: [{ result: [{ target: 'a.test' }] }] }));
    expect(missing.backlinks).toBeNull();
    expect(missing.domainRank).toBeNull();
    expect(missing.missing).toBe(true);
    expect(domainRankLabel('dataforseo')).toBe('Domain Rank (DataForSEO)');
    expect(domainRankLabel('dataforseo')).not.toMatch(/\bDR\b/);
    expect(domainRankLabel('ahrefs_csv')).toBe('DR (Ahrefs, nhập CSV)');
  });

  it('stops on budget exhaustion without writing a snapshot', async () => {
    const previous = process.env.SEO_COMPETITOR_ENABLED;
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const upsert = jest.fn();
    const status = jest.fn();
    const service = new SeoBacklinksService(
      { tableReady: async () => true, upsert, list: async () => [] } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'client.test', competitors: [] }), tableReady: async () => true, list: async () => [] } as never,
      { upsertSourceStatus: status, listSourceStatus: async () => [], listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [] }) } as never,
    );
    const http = jest.fn();
    const out = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http,
      budget: async () => ({ allow: false, reason: 'monthly' }),
    });
    expect(out.status).toBe('vượt ngân sách');
    expect(upsert).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ status: 'vượt ngân sách' }));
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });

  it('settles the backlink ledger with the response cost and releases when the call throws', async () => {
    const previous = process.env.SEO_COMPETITOR_ENABLED;
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const settled: number[] = [];
    const released: number[] = [];
    const budget = async () => ({
      allow: true,
      settle: async (cost: number) => { settled.push(cost); },
      release: async () => { released.push(1); },
    });
    const service = new SeoBacklinksService(
      { tableReady: async () => true, upsert: async () => undefined, list: async () => [] } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'client.test', competitors: [] }), tableReady: async () => true, list: async () => [] } as never,
      { upsertSourceStatus: async () => undefined, listSourceStatus: async () => [], listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'C', sites: [] }) } as never,
    );
    const ok = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ cost: 0.021, result: [{ backlinks: 12, referring_domains: 4, referring_domains_nofollow: 1, rank: 37 }] }] }),
      }),
      budget,
    });
    expect(ok.status).toBe('ok');
    expect(settled).toEqual([0.021]);

    settled.length = 0;
    const missing = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ result: [{ backlinks: 12, referring_domains: 4, referring_domains_nofollow: 1, rank: 37 }] }] }),
      }),
      budget,
    });
    expect(missing.status).toBe('ok');
    expect(settled).toEqual([0.002]);

    const failed = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => { throw new Error('backlinks down'); },
      budget,
    });
    expect(failed.status).toBe('lỗi nguồn');
    expect(released).toEqual([1]);
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });

  it('does not turn an unapproved CSV into a report snapshot', async () => {
    const previous = process.env.SEO_COMPETITOR_ENABLED;
    process.env.SEO_COMPETITOR_ENABLED = '1';
    const upsert = jest.fn();
    const removed: string[] = [];
    const service = new SeoBacklinksService(
      { tableReady: async () => true, upsert, list: async () => [], deleteByManualInput: async (id: string) => { removed.push(id); } } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'client.test' }), list: async () => [] } as never,
      {
        getManualInput: async () => ({
          id: '11111111-1111-4111-8111-111111111111',
          customer_id: '5',
          period: '2026-12',
          input_type: 'competitor_backlinks_csv',
          value_json: { rows: [{ domain: 'client.test', backlinks: '9', domain_rank: '4' }] },
          approval_status: 'pending',
        }),
        decideManualInput: async () => ({ approval_status: 'rejected' }),
      } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    await service.decideCsv('11111111-1111-4111-8111-111111111111', 'rejected', { restricted: false, allowedClientIds: [] }, 'ceo@ptt.test', 'ceo');
    expect(upsert).not.toHaveBeenCalled();
    expect(removed).toEqual(['11111111-1111-4111-8111-111111111111']);
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
  });
});
