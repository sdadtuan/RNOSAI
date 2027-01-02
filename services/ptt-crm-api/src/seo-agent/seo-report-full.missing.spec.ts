import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { SeoAiVisibilityService } from './seo-ai-visibility.service';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';
import { SeoCompetitorProfilesService } from './seo-competitor-profiles.service';
import { buildContentPeriodReport } from './seo-content-period';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';
import { snapshotNumberKeys } from './seo-report-full.figures';
import { buildFullReportModel, FullReportModel, ReportItem } from './seo-report-full.model';
import { renderFullReportPdf } from './seo-report-full.render';
import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { FullReportSnapshot } from './seo-report-full.types';
import { reconcileReport } from './seo-report-reconcile';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const FLAGS = ['SEO_COMPETITOR_ENABLED', 'SEO_KEYWORD_MAPPING_ENABLED', 'SEO_GSC_AI_ENABLED', 'SEO_AI_OVERVIEW_ENABLED'];
const CUSTOMERS = { customerSites: async () => ({ name: 'Khách giả', sites: [{ clientId: null }] }) } as never;
const ENGINE_MISSING = 'Chưa có dữ liệu. Lý do: chưa có kết quả WF05 của engine này trong kỳ.';

function snap(patch: Partial<SnapshotReaderBag> = {}): FullReportSnapshot {
  const bag: SnapshotReaderBag = {
    customerId: '5', customerName: 'Khách giả', period: '2026-12', closedAt: '2027-01-01T01:00:00.000Z',
    monthly: null, monthlyReason: null, indexing: null, indexingReason: null, ga4: null, content: null,
    manuals: [], manualsReason: null, profiles: null, profilesReason: null, backlinks: null, backlinksReason: null,
    metrics: null, metricsReason: null, mapping: null, mappingReason: null, trends: null, trendsReason: null,
    depth: null, depthReason: null, ai: null, aiReason: null,
    narrativeText: null, narrativeApproved: false, narrativeUnverified: [], acceptance: [],
    ...patch,
  };
  return JSON.parse(JSON.stringify(assembleFullSnapshot(bag)));
}

const chapter = (model: FullReportModel, id: string) => model.chapters.find((row) => row.id === id)!;
const find = (model: FullReportModel, key: string): ReportItem => model.chapters.flatMap((row) => row.items).find((row) => row.key === key)!;
const item = (snapshot: FullReportSnapshot, key: string) => find(buildFullReportModel(snapshot), key);
const check = (snapshot: FullReportSnapshot, code: string, model = buildFullReportModel(snapshot)) =>
  reconcileReport(snapshot, model).find((row) => row.ruleCode === code)!;

function expectMissing(snapshot: FullReportSnapshot, key: string, reason: string) {
  expect(item(snapshot, key)).toMatchObject({ value: null, status: 'missing', display: `Chưa có dữ liệu. Lý do: ${reason}.` });
  expectClean(snapshot);
}

function expectShown(snapshot: FullReportSnapshot, key: string, display: string) {
  expect(item(snapshot, key)).toMatchObject({ value: display, status: 'ok', display });
  expectClean(snapshot);
}

function expectClean(snapshot: FullReportSnapshot) {
  const failed = reconcileReport(snapshot, buildFullReportModel(snapshot)).filter((row) => row.level === 'block' && !row.passed);
  expect(failed).toEqual([]);
}

async function pdfPages(snapshot: FullReportSnapshot) {
  const pdf = await renderFullReportPdf(snapshot, { official: false });
  const dir = mkdtempSync(join(tmpdir(), 'seo-missing-pdf-'));
  const file = join(dir, 'report.pdf');
  writeFileSync(file, pdf.buffer);
  const parserPath = join(__dirname, '../../node_modules/pdf-parse/dist/pdf-parse/cjs/index.cjs');
  const script = `
    const { PDFParse } = require(${JSON.stringify(parserPath)});
    (async () => {
      const parser = new PDFParse({ data: require('fs').readFileSync(process.argv[1]) });
      process.stdout.write(JSON.stringify((await parser.getText()).pages.map((page) => page.text)));
      await parser.destroy();
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  try {
    const pages: string[] = JSON.parse(execFileSync(process.execPath, ['-e', script, file], { encoding: 'utf8' }));
    return (id: string) => pages[pdf.pageMap[`ref:ch${id}`] - 1].replace(/\s+/g, ' ');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function aiReader(overviewRows: unknown[] = [], geoRows: unknown[] = []) {
  const config = { databaseUrl: 'postgresql://unused' } as never;
  const inputs = { listManualInputs: async () => [], listSourceStatus: async () => [] } as never;
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('to_regclass')) return { rows: [{ name: 'ready' }] };
      if (sql.includes('FROM seo_ai_overview_checks')) return { rows: overviewRows };
      if (sql.includes('FROM seo_agent_geo_results')) return { rows: geoRows };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const overview = new SeoAiOverviewService(config, inputs, CUSTOMERS);
  const gsc = { readGscAiForReport: async () => ({ reason: null, siteClicks: 3, siteImpressions: 40, days: [], pages: [] }) };
  const service = new SeoAiVisibilityService(config, inputs, CUSTOMERS, gsc as never, overview);
  for (const target of [overview, service]) (target as unknown as { pool: unknown }).pool = pool;
  return service.readAiVisibilityForReport('5', '2026-12');
}

const overviewRow = (query: string) => ({ query, checked_at: '2026-12-05', has_ai_overview: true, source: 'serp' });
const geoRow = { engine: 'openai', brand_mentioned: false, own_domain_cited: false, ran_at: '2026-12-05', prompt_text: 'spa' };
const monthly = (patch: object) => ({ kpis: {}, previousKpis: {}, gscDaily: [], cwv: [], issues: [], technicalAudit: null, ...patch }) as never;
const content = (audit: Array<Record<string, unknown>>, flagOn = true) =>
  buildContentPeriodReport({ flagOn, period: '2026-12', plan: null, articles: [], audit });

function metricsReader(ready: boolean, ranks: unknown[], traffic: unknown[] = []) {
  return new SeoCompetitorMetricsService(
    { tablesReady: async () => ready, latestRanks: async () => ranks, listGaps: async () => [], listTraffic: async () => traffic } as never,
    { siteForCustomer: async () => ({ siteId: 's', domain: 'khach.test' }), list: async () => [] } as never,
    { listSourceStatus: async () => [] } as never,
    CUSTOMERS,
  );
}

describe('full report missing data', () => {
  const previous = FLAGS.map((flag) => process.env[flag]);
  beforeEach(() => { for (const flag of FLAGS) process.env[flag] = '1'; });
  afterEach(() => {
    FLAGS.forEach((flag, index) => {
      if (previous[index] === undefined) delete process.env[flag];
      else process.env[flag] = previous[index];
    });
  });

  describe('AI Overview', () => {
    const both = async (snapshot: FullReportSnapshot, display: string) => {
      const page = await pdfPages(snapshot);
      for (const [id, key] of [['07', 'ai_overview'], ['09', 'ai_overview_sep']]) {
        expect(item(snapshot, key).display).toBe(display);
        expect(page(id)).toMatch(new RegExp(`AI Overview:? ${display.replace(/\./g, '\\.')}`));
      }
      expectClean(snapshot);
    };

    it('is missing in both chapters when the GĐ3 flags are off', async () => {
      delete process.env.SEO_GSC_AI_ENABLED;
      delete process.env.SEO_AI_OVERVIEW_ENABLED;
      const ai = await aiReader();
      expect(ai.aiOverview.checkedQueries).toBe(0);
      const snapshot = snap({ ai });
      expectMissing(snapshot, 'ai_overview', 'tắt cờ');
      expectMissing(snapshot, 'ai_overview_sep', 'tắt cờ');
      expect(chapter(buildFullReportModel(snapshot), '09').status).toBe('missing');
      expect(chapter(buildFullReportModel(snapshot), '07').status).toBe('missing');
      await both(snapshot, 'Chưa có dữ liệu. Lý do: tắt cờ.');
    });

    it('is missing when no query was checked', async () => {
      const snapshot = snap({ ai: await aiReader() });
      expectMissing(snapshot, 'ai_overview', 'chưa kiểm');
      expect(chapter(buildFullReportModel(snapshot), '09').status).toBe('partial');
      await both(snapshot, 'Chưa có dữ liệu. Lý do: chưa kiểm.');
    });

    it('is missing when the source is absent, using the same reason in both chapters', async () => {
      await both(snap({ aiReason: 'lỗi nguồn' }), 'Chưa có dữ liệu. Lý do: lỗi nguồn.');
      for (const ai of [null, {}, { aiOverview: {} }, { aiOverview: { checkedQueries: null } }, { aiOverview: { checkedQueries: 0 } }]) {
        const snapshot = snap({ ai });
        const reason = ai ? 'chưa kiểm AI Overview' : 'chưa có dữ liệu';
        expectMissing(snapshot, 'ai_overview', reason);
        expectMissing(snapshot, 'ai_overview_sep', reason);
      }
      const bare = snap();
      bare.sources = bare.sources.filter((row) => row.key !== 'ai');
      expectMissing(bare, 'ai_overview_sep', 'chưa kiểm AI Overview');
    });

    it('shows the count when queries were checked', async () => {
      const snapshot = snap({ ai: await aiReader([overviewRow('a'), overviewRow('b')]) });
      expectShown(snapshot, 'ai_overview', '2');
      await both(snapshot, '2');
    });
  });

  it('shows 0 technical issues only after a technical audit', () => {
    expectMissing(snap({ monthly: monthly({}) }), 'issues', 'chưa có technical audit và chưa có lỗi kỹ thuật đã lưu trong kỳ');
    expectShown(snap({ monthly: monthly({ technicalAudit: { score: 100, pagesChecked: 20, date: '2026-12-10' } }) }), 'issues', '0');
    expectShown(snap({ monthly: monthly({ issues: [{ group: 'technical', code: 'x' }] }) }), 'issues', '1');
  });

  it('uses the mapping reader reason when there is no mapping', async () => {
    const read = (ready: boolean, rows: unknown[], period = '2026-12') =>
      new SeoKeywordMappingService({ tableReady: async () => ready, list: async () => rows } as never, CUSTOMERS).readMappingForReport('5', period, OPEN);
    expectMissing(snap({ mapping: await read(true, [], 'bad') }), 'mapping', 'kỳ không hợp lệ');
    expectMissing(snap({ mapping: await read(false, []) }), 'mapping', 'bảng mapping chưa có');
    expectMissing(snap({ mapping: await read(true, []) }), 'mapping', 'chưa có mapping trong kỳ');
    expectShown(snap({ mapping: await read(true, [{ status: 'suggested' }]) }), 'mapping', '0');
    expectShown(snap({ mapping: await read(true, [{ status: 'approved' }]) }), 'mapping', '1');
  });

  it('uses the profile reader reason when no profile is approved', async () => {
    const read = (ready: boolean, rows: unknown[]) =>
      new SeoCompetitorProfilesService({ tableReady: async () => ready, list: async () => rows } as never, CUSTOMERS).readProfilesForReport('5', '2026-12', OPEN);
    expectMissing(snap({ profiles: await read(false, []) }), 'profiles', 'bảng hồ sơ đối thủ chưa có');
    const empty = snap({ profiles: await read(true, []) });
    expectMissing(empty, 'profiles', 'chưa nhập hồ sơ đối thủ');
    expect(chapter(buildFullReportModel(empty), '06').status).toBe('missing');
    expectMissing(snap({ profiles: await read(true, [{ active: true, approval_status: 'pending' }]) }), 'profiles', 'chưa có hồ sơ đối thủ đã duyệt');
    expectShown(snap({ profiles: await read(true, [{ active: true, approval_status: 'approved' }]) }), 'profiles', '1');
  });

  it('keeps 0 keyword gaps only after a rank check', async () => {
    expectMissing(snap({ metrics: await metricsReader(true, []).readStored('5', 'bad') }), 'gap', 'kỳ không hợp lệ');
    expectMissing(snap({ metrics: await metricsReader(false, []).readStored('5', '2026-12') }), 'gap', 'bảng GĐ2-C chưa có');
    expectMissing(snap({ metrics: await metricsReader(true, []).readStored('5', '2026-12') }), 'gap', 'chưa có lần kiểm thứ hạng trong kỳ');
    const checked = await metricsReader(true, [{ keyword: 'spa', rank: 3, checkDate: '2026-12-02', top10: [] }]).readStored('5', '2026-12');
    expectShown(snap({ metrics: checked }), 'gap', '0');
  });

  it('shows a missing audit when the flag is off or nothing was crawled', () => {
    expectMissing(snap({ content: content([], false) }), 'audit', 'cờ audit nội dung đang tắt');
    const snapshot = snap({ content: content([]) });
    expectMissing(snapshot, 'audit', 'chưa crawl WF01 với audit nội dung');
    expect(chapter(buildFullReportModel(snapshot), '08').status).toBe('missing');
  });

  it('skips unscored pages and keeps a real score of 0', () => {
    const unscored = [{ qualityScore: null }, {}, { qualityScore: '' }];
    const none = snap({ content: content(unscored) });
    expect(none.contentQuality).toMatchObject({ score: null, pages: null });
    expectShown(none, 'audit', '3 trang');
    expectMissing(none, 'quality', 'các trang audit chưa có điểm chất lượng');
    expectMissing(none, 'health', 'thiếu cả điểm PDF tóm tắt và điểm chất lượng nội dung');

    const some = snap({ content: content([...unscored, { qualityScore: 80 }]) });
    expect(some.contentQuality).toEqual({ score: 80, pages: 1, reason: null });
    expectShown(some, 'quality', '80');

    const zero = snap({ content: content([{ qualityScore: 0 }]) });
    expectShown(zero, 'quality', '0');
    expect(item(zero, 'health').display.startsWith('0.')).toBe(true);
  });

  describe('CL13 with small ratios', () => {
    const indexing = (indexed: number) => ({
      customerId: '5', period: '2026-12', flagOn: true, sitemapUrlCount: 1000, sitemapUrlReason: null, submittedUrlCount: 1000,
      sitemapXmlUrlCount: 1000, inspectedUrlCount: 1000, indexedUrlCount: indexed, indexRate: indexed / 1000, reportIndexRate: indexed / 1000,
      reportIndexRateDisplay: '', reportIndexRateLabel: null, inspectionRatio: 1, inspectionProgress: '',
      notIndexedByReason: {}, knownUrlCount: null, knownUrlReason: null, sourceStatus: 'ok', sourceReason: '', daily: [], rows: [],
      sitemapCompare: [{ source: 'Sitemaps API', urlCount: 1000, asOf: null }],
    }) as never;
    const cl13 = (indexed: number, text: string, extra: Partial<SnapshotReaderBag> = {}) =>
      check(snap({ indexing: indexing(indexed), narrativeApproved: true, narrativeText: text, ...extra }), 'CL13');

    it('does not turn a 0.3 ratio into 0', () => {
      expect(snapshotNumberKeys(snap({ indexing: indexing(300) }))).not.toContain('0.00');
      expect(cl13(300, 'Có 0 lỗi.')).toMatchObject({ passed: false, details: { unknown: ['0'] } });
      expect(snapshotNumberKeys(snap({ monthly: monthly({ kpis: { '3': 0.001, '9': -0.2 } }) }))).not.toContain('0.00');
      expect(snapshotNumberKeys(snap({ monthly: monthly({ kpis: { '9': -0.2 } }) }))).not.toContain('-0.00');
    });

    it('compares percentages with the ratio times 100', () => {
      expect(cl13(300, 'Tỷ lệ index 30%.').passed).toBe(true);
      expect(cl13(333, 'Tỷ lệ index 33,3%.').passed).toBe(true);
      expect(cl13(800, 'Tỷ lệ index 80% và độ phủ 100%.').passed).toBe(true);
      expect(cl13(300, 'Tỷ lệ index 0,3%.').passed).toBe(false);
      expect(cl13(300, 'Có 30 trang.').passed).toBe(false);
      expect(cl13(300, 'CTR 4%.', { monthly: monthly({ kpis: { '9': 0.04 } }) }).passed).toBe(true);
      expect(cl13(300, 'CLS 10%.', { monthly: monthly({ kpis: { '3': 0.1 } }) }).passed).toBe(false);
    });

    it('accepts 0% only for a real zero ratio', () => {
      expect(cl13(300, 'Tỷ lệ 0%.').passed).toBe(false);
      expect(cl13(300, 'Tỷ lệ 0%.', { monthly: monthly({ kpis: { '7': 0 } }) }).passed).toBe(false);
      expect(cl13(300, 'Tỷ lệ 0%.', { monthly: monthly({ kpis: { '9': 0.00001 } }) }).passed).toBe(false);
      expect(cl13(0, 'Tỷ lệ index 0%.').passed).toBe(true);
      expect(cl13(0, 'Có 0 trang.').passed).toBe(true);
    });

    it('keeps the keys of integers and decimals from 0.5', () => {
      const keys = snapshotNumberKeys(snap({ monthly: monthly({ kpis: { '7': 12, '10': 7.26, '3': 0.5 } }) }));
      expect(keys.sort()).toEqual(['0.50', '1.00', '12.00', '7.00', '7.26', '7.30']);
    });
  });

  it('corrects scores in older snapshots without changing them', async () => {
    const old = snap({ content: buildContentPeriodReport({ flagOn: true, period: '2026-12', plan: null, articles: null, audit: [{ url: 'https://example.test/a', qualityScore: null }] }) });
    old.contentQuality = { score: 0, pages: 1, reason: null };
    old.health = { ...old.health, score: 0, content: 0, note: 'Chỉ có điểm chất lượng nội dung.' };
    const before = JSON.stringify(old);
    expectMissing(old, 'quality', 'các trang audit chưa có điểm chất lượng');
    expectMissing(old, 'health', 'thiếu cả điểm PDF tóm tắt và điểm chất lượng nội dung');
    expect(snapshotNumberKeys(old)).not.toContain('0.00');
    const page = (await pdfPages(old))('08');
    expect(page).toContain('https://example.test/a · Chưa có dữ liệu. Lý do: trang chưa có điểm chất lượng.');
    expect(JSON.stringify(old)).toBe(before);

    old.health = { ...old.health, score: 56, existing: 80 };
    expectShown(old, 'health', '80. Chỉ có điểm PDF tóm tắt. Điểm chất lượng nội dung chưa có dữ liệu.');
  });

  it('shows WF05 engines without results as missing and keeps real zeros', async () => {
    const snapshot = snap({ ai: await aiReader([], [geoRow]) });
    expectShown(snapshot, 'wf05_openai', 'openai: 1 kết quả, nhắc thương hiệu 0, trích domain 0');
    expect(item(snapshot, 'wf05_perplexity')).toMatchObject({ value: null, status: 'missing', display: ENGINE_MISSING });
    expect((await pdfPages(snapshot))('09')).toContain(ENGINE_MISSING);
    expectMissing(snap({ ai: await aiReader() }), 'wf05', 'chưa có kết quả WF05 trong kỳ');

    const broken = (row: object) => snap({ ai: { wf05: { reason: null, engines: [{ engine: 'gemini', ...row }] } } });
    expect(item(broken({ results: null, brandMentioned: null, ownDomainCited: null }), 'wf05_gemini').display).toBe(ENGINE_MISSING);
    expectMissing(broken({ results: 2, brandMentioned: null, ownDomainCited: 1 }), 'wf05_gemini', 'thiếu số lần nhắc thương hiệu hoặc trích domain của engine này');
  });

  it('keeps real zeros for GSC, GA4, traffic and Top 10', async () => {
    const snapshot = snap({
      monthly: monthly({ kpis: { '7': 0, '8': 10 } }),
      ga4: { reason: null, channels: [], propertyTotals: { sessions: 0 } } as never,
      metrics: await metricsReader(true, [], [{ domain: 'khach.test', estimated_traffic: 0 }]).readStored('5', '2026-12'),
      depth: { top10: 0, top100: 0, reason: null },
    });
    for (const key of ['gsc_clicks', 'organic_sessions']) expect(item(snapshot, key)).toMatchObject({ value: 0, status: 'ok', display: '0' });
    for (const key of ['traffic', 'top10', 'top100']) expectShown(snapshot, key, '0');
  });

  describe('reconciliation', () => {
    const empty = async () => snap({
      monthly: monthly({}),
      content: content([]),
      mapping: { approved: [], reason: 'chưa có mapping trong kỳ' },
      profiles: { comparison: [], reason: 'chưa nhập hồ sơ đối thủ' },
      metrics: await metricsReader(true, []).readStored('5', '2026-12'),
      ai: await aiReader([], [geoRow]),
    });

    it('passes when every absent figure is shown as missing', async () => {
      const snapshot = await empty();
      for (const code of ['CL8', 'CL12', 'CL13', 'CL15']) expect(check(snapshot, code).passed).toBe(true);
    });

    it.each(['issues', 'mapping', 'profiles', 'gap', 'ai_overview', 'ai_overview_sep', 'audit', 'quality', 'health', 'wf05_perplexity'])(
      'CL12 and CL15 block a 0 shown for missing %s',
      async (key) => {
        const snapshot = await empty();
        const model = buildFullReportModel(snapshot);
        Object.assign(find(model, key), { value: '0', display: '0', status: 'ok', reason: null });
        expect(check(snapshot, 'CL12', model)).toMatchObject({ level: 'block', passed: false, details: { badItems: [key] } });
        expect(check(snapshot, 'CL15', model)).toMatchObject({ passed: false, details: { mismatches: [key] } });
        Object.assign(find(model, key), { value: null, display: 'Chưa có dữ liệu.', status: 'ok' });
        expect(check(snapshot, 'CL12', model).passed).toBe(false);
      },
    );

    it('CL13 does not accept placeholder zeros from missing sources', async () => {
      const ai = await aiReader();
      const withEmptyEngine = { ...ai, wf05: { reason: null, engines: [{ engine: 'gemini', results: 0, brandMentioned: 0, ownDomainCited: 0 }] } };
      for (const payload of [ai, withEmptyEngine]) {
        const snapshot = snap({ ai: payload, monthly: monthly({ cwvTotal: 0, geoTotal: 0 }), narrativeApproved: true, narrativeText: 'Có 0 truy vấn.' });
        expect(check(snapshot, 'CL13')).toMatchObject({ passed: false, details: { unknown: ['0'] } });
      }
      const real = snap({ ai: await aiReader([], [geoRow]), narrativeApproved: true, narrativeText: 'Có 0 lần nhắc.' });
      expect(check(real, 'CL13').passed).toBe(true);
    });
  });
});
