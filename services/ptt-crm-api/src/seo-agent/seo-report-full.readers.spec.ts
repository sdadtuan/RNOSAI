import { SeoAiVisibilityService } from './seo-ai-visibility.service';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';
import { buildFullReportModel } from './seo-report-full.model';
import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { reconcileReport } from './seo-report-reconcile';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const FLAGS = ['SEO_COMPETITOR_ENABLED', 'SEO_GSC_AI_ENABLED', 'SEO_AI_OVERVIEW_ENABLED'];

function bag(patch: Partial<SnapshotReaderBag>): SnapshotReaderBag {
  return {
    customerId: '5', customerName: 'Khách giả', period: '2026-12', closedAt: '2027-01-01T01:00:00.000Z',
    monthly: null, monthlyReason: null, indexing: null, indexingReason: null, ga4: null, content: null,
    manuals: [], manualsReason: null, profiles: null, profilesReason: null, backlinks: null, backlinksReason: null,
    metrics: null, metricsReason: null, mapping: null, mappingReason: null, trends: null, trendsReason: null,
    depth: null, depthReason: null, ai: null, aiReason: null,
    narrativeText: null, narrativeApproved: false, narrativeUnverified: [], acceptance: [],
    ...patch,
  };
}

/** JSON round trip, as the snapshot is stored in jsonb. */
function stored(patch: Partial<SnapshotReaderBag>) {
  return JSON.parse(JSON.stringify(assembleFullSnapshot(bag(patch))));
}

function items(snapshot: ReturnType<typeof stored>, chapterId: string) {
  return buildFullReportModel(snapshot).chapters.find((row) => row.id === chapterId)?.items ?? [];
}

describe('full report built from the real readers', () => {
  const previous = FLAGS.map((flag) => process.env[flag]);
  beforeEach(() => { for (const flag of FLAGS) process.env[flag] = '1'; });
  afterEach(() => {
    FLAGS.forEach((flag, index) => {
      if (previous[index] === undefined) delete process.env[flag];
      else process.env[flag] = previous[index];
    });
  });

  function metricsService(traffic: Array<{ domain: string; estimated_traffic: number }>) {
    return new SeoCompetitorMetricsService(
      {
        tablesReady: async () => true,
        latestRanks: async () => [],
        listGaps: async () => [],
        listTraffic: async () => traffic.map((row) => ({ ...row, source: 'labs', fetched_at: '2026-12-20', label: 'ước tính' })),
      } as never,
      { siteForCustomer: async () => ({ siteId: 's', domain: 'khach.test' }), list: async () => [] } as never,
      { listSourceStatus: async () => [] } as never,
      { customerSites: async () => ({ name: 'Khách giả', sites: [{ clientId: null }] }) } as never,
    );
  }

  it('chapter 07 finds client traffic without rank checks or backlinks', async () => {
    const metrics = await metricsService([
      { domain: 'aaa-doi-thu.test', estimated_traffic: 999 },
      { domain: 'khach.test', estimated_traffic: 90 },
    ]).readMetricsForReport('5', '2026-12', OPEN);
    expect(metrics).toMatchObject({ clientDomain: 'khach.test', ranks: [] });
    const snapshot = stored({ metrics, backlinks: { rows: [], reason: 'chưa có snapshot backlink trong kỳ' } });
    expect(items(snapshot, '07').find((row) => row.key === 'traffic')).toMatchObject({ status: 'ok', display: '90' });
    expect(reconcileReport(snapshot, buildFullReportModel(snapshot)).find((row) => row.ruleCode === 'CL15')?.passed).toBe(true);
  });

  it('chapter 07 never falls back to the first traffic row', async () => {
    const metrics = await metricsService([{ domain: 'aaa-doi-thu.test', estimated_traffic: 999 }]).readMetricsForReport('5', '2026-12', OPEN);
    expect(items(stored({ metrics }), '07').find((row) => row.key === 'traffic')?.status).toBe('missing');
  });

  it('chapter 07 still reads older snapshots that have no clientDomain', () => {
    const traffic = [{ domain: 'aaa-doi-thu.test', estimated_traffic: 999 }, { domain: 'khach.test', estimated_traffic: 90 }];
    const byRank = stored({ metrics: { gaps: [], traffic, ranks: [{ client_domain: 'khach.test' }] } });
    const byBacklink = stored({ metrics: { gaps: [], traffic, ranks: [] }, backlinks: { rows: [{ role: 'client', domain: 'khach.test' }] } });
    for (const snapshot of [byRank, byBacklink]) {
      expect(items(snapshot, '07').find((row) => row.key === 'traffic')?.display).toBe('90');
    }
  });

  it('chapter 09 shows each WF05 engine from readAiVisibilityForReport', async () => {
    const geo = (engine: string, mentioned: boolean, cited: boolean) => ({
      engine, brand_mentioned: mentioned, brand_position: mentioned ? 1 : null, own_domain_cited: cited,
      citation_urls: [], citation_domains: [], competitors_mentioned: [], ran_at: '2026-12-05 10:00:00+07', prompt_text: 'spa',
    });
    const query = jest.fn(async (sql: string, _values?: unknown[]) => {
      if (sql.includes("to_regclass('public.seo_agent_geo_results')")) return { rows: [{ name: 'seo_agent_geo_results' }] };
      if (sql.includes('FROM seo_agent_geo_results')) {
        return { rows: [geo('openai', true, true), geo('openai', true, false), geo('openai', false, false), geo('gemini', true, true)] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const service = new SeoAiVisibilityService(
      { databaseUrl: 'postgresql://unused' } as never,
      { listManualInputs: async () => [] } as never,
      {} as never,
      { readGscAiForReport: async () => ({ reason: null, siteClicks: 10, siteImpressions: 100, days: [], pages: [] }) } as never,
      { readAiOverviewForReport: async () => ({ reason: null, rows: [], checkedQueries: 4 }) } as never,
    );
    (service as unknown as { pool: unknown }).pool = { query };

    const ai = await service.readAiVisibilityForReport('5', '2026-12');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM seo_agent_geo_results'), ['5', '2026-12-01', '2026-12-31']);
    const snapshot = stored({ ai });
    const chapter = items(snapshot, '09');
    expect(chapter.filter((row) => row.key.startsWith('wf05')).map((row) => [row.key, row.display])).toEqual([
      ['wf05_openai', 'openai: 3 kết quả, nhắc thương hiệu 2, trích domain 1'],
      ['wf05_gemini', 'gemini: 1 kết quả, nhắc thương hiệu 1, trích domain 1'],
      ['wf05_perplexity', 'Chưa có dữ liệu. Lý do: chưa có kết quả WF05 của engine này trong kỳ.'],
    ]);
    expect(chapter.find((row) => row.key === 'ai_impressions')?.value).toBe(100);
    expect(chapter.find((row) => row.key === 'ai_overview_sep')?.display).toBe('4');
    expect(reconcileReport(snapshot, buildFullReportModel(snapshot)).find((row) => row.ruleCode === 'CL15')?.passed).toBe(true);
  });
});
