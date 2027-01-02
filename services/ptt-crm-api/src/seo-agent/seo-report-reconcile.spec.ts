import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { buildFullReportModel } from './seo-report-full.model';
import { reconcileReport } from './seo-report-reconcile';

function baseBag(): SnapshotReaderBag {
  return {
    customerId: '5', customerName: 'Khách giả', period: '2026-11', closedAt: '2026-12-01T01:00:00.000Z',
    monthly: { kpis: { '7': 12, '8': 400 }, previousKpis: { '7': 10, '8': 300 }, gscDaily: [], cwv: [], issues: [] } as never,
    monthlyReason: null,
    indexing: {
      customerId: '5', period: '2026-11', flagOn: true, sitemapUrlCount: 100, sitemapUrlReason: null, submittedUrlCount: 100,
      sitemapXmlUrlCount: 100, inspectedUrlCount: 100, indexedUrlCount: 80, indexRate: 0.8, reportIndexRate: 0.8,
      reportIndexRateDisplay: '80%', reportIndexRateLabel: null, inspectionRatio: 1, inspectionProgress: 'đã kiểm 100/100 URL sitemap',
      notIndexedByReason: {}, knownUrlCount: null, knownUrlReason: null, sourceStatus: 'ok', sourceReason: '', daily: [], rows: [],
      sitemapCompare: [{ source: 'Sitemaps API', urlCount: 100, asOf: null }],
    },
    indexingReason: null,
    ga4: { flagOn: true, period: '2026-11', synced: true, reason: null, channels: [], channelTotals: { sessions: 36, engagedSessions: 1, engagementRate: 1, eventCount: 1, keyEvents: 1 }, propertyTotals: { sessions: 36, engagedSessions: 1, engagementRate: 1, eventCount: 1, keyEvents: 1 }, reconciled: true, reconcileNote: null, previousPropertySessions: 40, sessionsChangeLabel: 'chưa đủ mẫu' },
    content: { flagOn: true, period: '2026-11', plannedCount: 16, plannedReason: null, publishedCount: 10, publishedReason: null, indexedCount: 8, indexedReason: null, articlesWithoutIndexData: 0, articles: [], audit: [{ qualityScore: 70 }], auditReason: null, plan: null, manualLabel: null },
    manuals: [{ id: 'm1', input_type: 'note', approval_status: 'approved', entered_by: 'seo', entered_at: '2026-11-02T00:00:00Z' }],
    manualsReason: null,
    profiles: { comparison: [], reason: null }, profilesReason: null,
    backlinks: { rows: [], reason: 'chưa có snapshot backlink trong kỳ' }, backlinksReason: null,
    metrics: { gaps: [], traffic: [], reason: null }, metricsReason: null,
    mapping: { approved: [], reason: null }, mappingReason: null,
    trends: { snapshot: { compare_period_label: 'tháng 11/2025', compare_from: '2025-11-01', compare_to: '2025-11-30' }, reason: null }, trendsReason: null,
    depth: { top10: 1, top100: 1, reason: null }, depthReason: null,
    ai: { gscAi: { siteImpressions: 20, pages: [{ impressions: 3 }], reason: null }, aiOverview: { checkedQueries: 2, reason: null }, wf05: { reason: null, engines: [{ engine: 'openai', results: 4, brandMentioned: 2, ownDomainCited: 1 }] } },
    aiReason: null,
    narrativeText: null, narrativeApproved: false, narrativeUnverified: [], acceptance: [],
  };
}

function run(patch: (bag: SnapshotReaderBag) => void = () => undefined) {
  const bag = baseBag();
  patch(bag);
  const snapshot = assembleFullSnapshot(bag);
  const model = buildFullReportModel(snapshot);
  return { snapshot, model, rows: reconcileReport(snapshot, model) };
}

function failed(code: string, patch: (bag: SnapshotReaderBag) => void) {
  return run(patch).rows.find((row) => row.ruleCode === code);
}

describe('monthly report reconciliation', () => {
  it('passes a clean fixture', () => {
    const rows = run().rows;
    expect(rows).toHaveLength(16);
    expect(rows.filter((row) => !row.passed).map((row) => row.ruleCode)).toEqual([]);
  });

  it('CL1 warns when a source range differs from the standard period', () => {
    const { snapshot, model } = run();
    const trends = snapshot.sources.find((row) => row.key === 'trends');
    if (trends) trends.actualRange = '2026-11-14/2026-11-29';
    const row = reconcileReport(snapshot, model).find((item) => item.ruleCode === 'CL1');
    expect(row?.passed).toBe(false);
    expect(row?.level).toBe('warn');
  });

  it('CL2 warns when GA4 channel total differs from the property total', () => {
    const row = failed('CL2', (bag) => { if (bag.ga4?.channelTotals) bag.ga4.channelTotals.sessions = 39; });
    expect(row?.message).toContain('39');
    expect(row?.message).toContain('36');
  });

  it('CL3 warns on an unexpected zero', () => {
    const row = failed('CL3', (bag) => { if (bag.monthly) bag.monthly.kpis['8'] = 0; });
    expect(row?.passed).toBe(false);
  });

  it('CL4 warns when sitemap counts differ', () => {
    const row = failed('CL4', (bag) => { if (bag.indexing) bag.indexing.sitemapCompare.push({ source: 'XML', urlCount: 88, asOf: null }); });
    expect(row?.passed).toBe(false);
  });

  it('CL5 blocks a handwritten page reference', () => {
    const { snapshot, model } = run();
    model.texts.push('xem trang 12');
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL5')?.passed).toBe(false);
  });

  it('CL6 warns when a target exceeds +30 percent', () => {
    const { snapshot, model } = run();
    (snapshot as { targets?: Array<{ baseline: number; target: number }> }).targets = [{ baseline: 100, target: 400 }];
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL6')?.passed).toBe(false);
  });

  it('CL7 blocks a growth label without a previous period', () => {
    const { snapshot, model } = run((bag) => { if (bag.monthly) bag.monthly.previousKpis = { '7': null, '8': null }; });
    model.texts.push('Tăng trưởng tìm kiếm');
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL7')?.passed).toBe(false);
  });

  it('CL8 blocks production counts that disagree', () => {
    const { snapshot, model } = run();
    model.chapters[1].items.push({ ...model.chapters[1].items[0], value: 20, display: '20' });
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL8')?.passed).toBe(false);
  });

  it('CL8 blocks any shared metric that disagrees across chapters', () => {
    const { snapshot, model } = run();
    const item = model.chapters[2].items.find((row) => row.key === 'index_rate')!;
    item.value = 0.1;
    item.display = '10%';
    const overview = model.chapters[8].items.find((row) => row.key === 'ai_overview_sep')!;
    overview.value = '9';
    overview.display = '9';
    const row = reconcileReport(snapshot, model).find((check) => check.ruleCode === 'CL8');
    expect(row?.passed).toBe(false);
    expect(row?.details.mismatches).toEqual(expect.arrayContaining(['index_rate', 'ai_overview']));
  });

  it('CL8 blocks a single-chapter metric that differs from the snapshot value', () => {
    const { snapshot, model } = run();
    const item = model.chapters[1].items.find((row) => row.key === 'published')!;
    item.value = 99;
    item.display = '99';
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL8')?.details.mismatches).toEqual(['published']);
  });

  it('CL8 accepts missing AI Overview in both chapters', () => {
    expect(failed('CL8', (bag) => { bag.ai = null; bag.aiReason = 'tắt cờ'; })?.passed).toBe(true);
  });

  it('CL8 does not block only because published exceeds planned', () => {
    const { snapshot, model } = run((bag) => {
      if (bag.content) {
        bag.content.plannedCount = 4;
        bag.content.publishedCount = 10;
      }
    });
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL8')?.passed).toBe(true);
  });

  it('CL9 blocks Trends without a comparison period', () => {
    const row = failed('CL9', (bag) => { bag.trends = { snapshot: { compare_period_label: '' }, reason: null }; });
    expect(row?.passed).toBe(false);
    expect(row?.level).toBe('block');
  });

  it('CL10 warns when a percent change is shown on a small sample', () => {
    const row = failed('CL10', (bag) => {
      if (bag.ga4?.propertyTotals) bag.ga4.propertyTotals.sessions = 20;
      if (bag.ga4) bag.ga4.sessionsChangeLabel = '+12%';
    });
    expect(row?.passed).toBe(false);
  });

  it('CL11 blocks a page sum used as the site total', () => {
    const { snapshot, model } = run((bag) => {
      bag.ai = { gscAi: { siteImpressions: null, pages: [{ impressions: 9 }], reason: null } };
    });
    const value = snapshot.values.find((row) => row.key === 'ai_impressions');
    if (value) { value.value = 9; value.status = 'ok'; value.display = '9'; }
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL11')?.passed).toBe(false);
  });

  it('CL12 blocks missing data replaced by zero', () => {
    const { snapshot, model } = run();
    const value = snapshot.values.find((row) => row.key === 'gsc_clicks');
    if (value) { value.status = 'missing'; value.value = 0; value.display = '0'; }
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL12')?.passed).toBe(false);
  });

  it('CL13 blocks a narrative number outside the snapshot', () => {
    const row = failed('CL13', (bag) => { bag.narrativeApproved = true; bag.narrativeText = 'Có 999 lượt.'; });
    expect(row?.passed).toBe(false);
  });

  it('CL13 accepts a payload number written with a thousand separator', () => {
    const row = failed('CL13', (bag) => {
      if (bag.monthly?.kpis) bag.monthly.kpis['8'] = 4000;
      bag.narrativeApproved = true;
      bag.narrativeText = 'Có 4.000 hiển thị.';
    });
    expect(row?.passed).toBe(true);
  });

  it('CL14 blocks a number without a source screen', () => {
    const { snapshot, model } = run();
    model.chapters[0].items[0].sourceRoute = '';
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL14')?.passed).toBe(false);
  });

  it('CL14 blocks a source route that is not a CRM screen', () => {
    const { snapshot, model } = run();
    model.chapters[0].items[0].sourceRoute = '/seo/khong-co';
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL14')?.passed).toBe(false);
  });

  it('CL15 blocks a model number that differs from the source snapshot', () => {
    const { snapshot, model } = run();
    model.chapters[0].items[0].value = 1;
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL15')?.passed).toBe(false);
  });

  it('CL15 blocks a computed traffic figure that differs from the client payload row', () => {
    const { snapshot, model } = run((bag) => {
      bag.metrics = { gaps: [], traffic: [{ domain: 'khach.test', estimated_traffic: 90 }], ranks: [{ client_domain: 'khach.test' }], trafficReason: null };
    });
    const traffic = model.chapters.find((chapter) => chapter.id === '07')?.items.find((item) => item.key === 'traffic');
    if (traffic) { traffic.value = '12'; traffic.display = '12'; traffic.status = 'ok'; }
    expect(reconcileReport(snapshot, model).find((row) => row.ruleCode === 'CL15')?.passed).toBe(false);
  });

  it('CL16 blocks unapproved manual input', () => {
    const row = failed('CL16', (bag) => { bag.manuals = [{ id: 'm1', input_type: 'note', approval_status: 'pending', entered_by: 'seo', entered_at: '2026-11-02T00:00:00Z' }]; });
    expect(row?.passed).toBe(false);
  });
});
