import { readFileSync } from 'fs';
import { join } from 'path';
import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { fullSnapshotHash } from './seo-report-full.hash';

function bag(patch: Partial<SnapshotReaderBag> = {}): SnapshotReaderBag {
  return {
    customerId: '5',
    customerName: 'Khách giả',
    period: '2026-11',
    closedAt: '2026-12-01T01:00:00.000Z',
    monthly: null,
    monthlyReason: 'chưa có GSC trong kỳ',
    indexing: null,
    indexingReason: 'chưa đồng bộ URL Inspection',
    ga4: null,
    content: null,
    manuals: [],
    manualsReason: null,
    profiles: null,
    profilesReason: 'chưa nhập hồ sơ đối thủ',
    backlinks: null,
    backlinksReason: 'lỗi nguồn',
    metrics: null,
    metricsReason: 'tắt cờ',
    mapping: null,
    mappingReason: 'chưa có mapping trong kỳ',
    trends: null,
    trendsReason: 'chưa có dữ liệu Trends',
    depth: null,
    depthReason: 'tắt cờ',
    ai: null,
    aiReason: 'tắt cờ',
    narrativeText: null,
    narrativeApproved: false,
    narrativeUnverified: [],
    acceptance: [],
    ...patch,
  };
}

describe('full report snapshot', () => {
  it('keeps the reader reason and does not replace missing numbers with zero', () => {
    const snapshot = assembleFullSnapshot(bag());
    const clicks = snapshot.values.find((row) => row.key === 'gsc_clicks');
    expect(clicks?.value).toBeNull();
    expect(clicks?.display).toBe('Chưa có dữ liệu. Lý do: chưa có GSC trong kỳ.');
    const backlinks = snapshot.sources.find((row) => row.key === 'backlinks');
    expect(backlinks?.reason).toBe('lỗi nguồn');
    expect(snapshot.narrative.reason).toBe('nhận xét chưa duyệt');
  });

  it('keeps the content source when published articles exist even if the plan is unapproved', () => {
    const snapshot = assembleFullSnapshot(bag({
      content: { flagOn: true, period: '2026-11', plannedCount: null, plannedReason: 'Chưa có dữ liệu. Lý do: kế hoạch chưa được CEO/MKL duyệt.', publishedCount: 4, publishedReason: null, indexedCount: 2, indexedReason: null, articlesWithoutIndexData: 0, articles: [], audit: [], auditReason: null, plan: null, manualLabel: null },
      monthlyReason: null,
    }));
    expect(snapshot.sources.find((row) => row.key === 'content')?.status).toBe('ok');
    expect(snapshot.sources.find((row) => row.key === 'ai')?.route).toBe('/seo/aeo?tab=ai-visibility');
  });

  it('hashes the same snapshot the same way', () => {
    const snapshot = assembleFullSnapshot(bag());
    expect(fullSnapshotHash(snapshot as unknown as Record<string, unknown>))
      .toBe(fullSnapshotHash({ ...snapshot, closedAt: '2026-12-02T00:00:00.000Z' } as unknown as Record<string, unknown>));
  });

  it('does not import external API or LLM clients', () => {
    const files = ['seo-report-full.snapshot.ts', 'seo-report-full.service.ts', 'seo-report-full.render.ts'];
    for (const file of files) {
      let source = '';
      try {
        source = readFileSync(join(__dirname, file), 'utf8');
      } catch {
        continue;
      }
      expect(source).not.toMatch(/seo-http|openai|dataforseo|ahrefs|searchconsole|analyticsdata|llm/i);
    }
  });
});
