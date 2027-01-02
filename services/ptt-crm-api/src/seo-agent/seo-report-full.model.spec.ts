import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { buildFullReportModel } from './seo-report-full.model';

function snapshot() {
  const bag: SnapshotReaderBag = {
    customerId: '5',
    customerName: 'Khách giả',
    period: '2026-11',
    closedAt: '2026-12-01T01:00:00.000Z',
    monthly: {
      kpis: { '7': 120, '8': 4000 },
      previousKpis: {},
      gscDaily: [{ day: '2026-11-01', clicks: 4, impressions: 40, position: 8 }],
      cwv: [{ url: 'https://example.test', device: 'mobile' }],
      issues: [],
    } as never,
    monthlyReason: null,
    indexing: {
      customerId: '5', period: '2026-11', flagOn: true,
      sitemapUrlCount: 100, sitemapUrlReason: null, submittedUrlCount: 100, sitemapXmlUrlCount: 100,
      inspectedUrlCount: 100, indexedUrlCount: 80, indexRate: 0.8, reportIndexRate: 0.8, reportIndexRateDisplay: '80%', reportIndexRateLabel: null, inspectionRatio: 1,
      inspectionProgress: 'đã kiểm 100/100 URL sitemap', notIndexedByReason: { 'Crawled - currently not indexed': 20 },
      knownUrlCount: null, knownUrlReason: null, sourceStatus: 'ok', sourceReason: '',
      daily: [{ day: '2026-11-02', inspected: 100, indexed: 80 }], rows: [],
      sitemapCompare: [{ source: 'Sitemaps API', urlCount: 100, asOf: null }],
    },
    indexingReason: null,
    ga4: { flagOn: true, period: '2026-11', synced: true, reason: null, channels: [{ channel: 'Organic Search', sessions: 36, engagedSessions: 20, engagementRate: 0.5, eventCount: 1, keyEvents: 1 }], channelTotals: { sessions: 39, engagedSessions: 20, engagementRate: 0.5, eventCount: 1, keyEvents: 1 }, propertyTotals: { sessions: 36, engagedSessions: 20, engagementRate: 0.5, eventCount: 1, keyEvents: 1 }, reconciled: false, reconcileNote: 'lệch', previousPropertySessions: 30, sessionsChangeLabel: 'chưa đủ mẫu' },
    content: { flagOn: true, period: '2026-11', plannedCount: 16, plannedReason: null, publishedCount: 16, publishedReason: null, indexedCount: 10, indexedReason: null, articlesWithoutIndexData: 0, articles: [], audit: [{ qualityScore: 80 }, { qualityScore: 60 }], auditReason: null, plan: null, manualLabel: null },
    manuals: [],
    manualsReason: null,
    profiles: { comparison: [{ domain: 'doi-thu.test' }], reason: null },
    profilesReason: null,
    backlinks: { rows: [{ role: 'client', domain: 'khach.test', backlinks: 12, referring_domains: 4, domain_rank: 20 }], reason: null },
    backlinksReason: null,
    metrics: { gaps: [{ keyword: 'a' }], traffic: [{ domain: 'aaa-doi-thu.test', estimated_traffic: 999 }, { domain: 'khach.test', estimated_traffic: 90 }], ranks: [{ client_domain: 'khach.test' }], gapReason: null, trafficReason: null },
    metricsReason: null,
    mapping: { approved: [{ keyword: 'a' }], reason: null },
    mappingReason: null,
    trends: { snapshot: { compare_period_label: 'tháng 11/2025', compare_from: '2025-11-01', compare_to: '2025-11-30' }, reason: null },
    trendsReason: null,
    depth: { top10: 3, top100: 8, top100Reason: null, reason: null },
    depthReason: null,
    ai: { gscAi: { siteImpressions: 50, reason: null }, aiOverview: { checkedQueries: 6, reason: null }, wf05: { reason: null, engines: [{ engine: 'openai', results: 4, brandMentioned: 2, ownDomainCited: 1 }, { engine: 'gemini', results: 3, brandMentioned: 1, ownDomainCited: 0 }] } },
    aiReason: null,
    narrativeText: null,
    narrativeApproved: false,
    narrativeUnverified: [],
    acceptance: [{ id: '1', url: 'https://example.test/a', checkItem: 'title', passed: true, note: '', checkedBy: 'seo', checkedAt: '2026-11-20T00:00:00.000Z' }],
  };
  return assembleFullSnapshot(bag);
}

describe('full report model chapters', () => {
  const model = buildFullReportModel(snapshot());
  const snap = snapshot();

  it.each([
    ['01', 'gsc_clicks', 120],
    ['01', 'organic_sessions', 36],
    ['01', 'ai_impressions', 50],
    ['02', 'planned', 16],
    ['02', 'published', 16],
    ['02', 'indexed_articles', 10],
    ['03', 'kpi12', 80],
    ['04', 'gsc_impressions', 4000],
    ['05', 'mapping', '1'],
    ['06', 'profiles', '1'],
    ['07', 'backlinks', '12'],
    ['07', 'traffic', '90'],
    ['08', 'quality', '70'],
    ['09', 'ai_impressions', 50],
  ])('chapter %s keeps source value %s', (chapterId, key, expected) => {
    const chapter = model.chapters.find((row) => row.id === chapterId);
    const item = chapter?.items.find((row) => row.key === key);
    const source = snap.values.find((row) => row.key === key);
    expect(item?.value).toEqual(expected);
    if (source) expect(item?.value).toEqual(source.value);
    expect(item?.sourceRoute).toBeTruthy();
  });

  it('reads client estimated traffic and WF05 engines from the stored reader shape', () => {
    const traffic = model.chapters.find((row) => row.id === '07')?.items.find((row) => row.key === 'traffic');
    expect(traffic?.display).toBe('90');
    expect(traffic?.display).not.toContain('999');
    const wf05 = model.chapters.find((row) => row.id === '09')?.items.filter((row) => row.key.startsWith('wf05')) ?? [];
    expect(wf05.map((row) => row.display).join(' ')).toContain('openai');
    expect(wf05.map((row) => row.display).join(' ')).toContain('4');
    expect(wf05.some((row) => row.display === '10')).toBe(false);
    expect(wf05[0]?.sourceRoute).toBe('/seo/aeo?tab=ai-visibility');
  });

  it('uses the shared index rate and keeps chapters 10 to 14 as GĐ5 placeholders', () => {
    const rate = model.chapters.find((row) => row.id === '03')?.items.find((row) => row.key === 'index_rate');
    expect(rate?.display).toBe(snap.indexRate.display);
    expect(rate?.value).toBe(snap.indexRate.rate);
    for (const id of ['10', '11', '12', '13', '14']) {
      const chapter = model.chapters.find((row) => row.id === id);
      expect(chapter?.status).toBe('placeholder');
      expect(chapter?.items[0]?.display).toContain('phần tư vấn thuộc GĐ5');
    }
  });
});
