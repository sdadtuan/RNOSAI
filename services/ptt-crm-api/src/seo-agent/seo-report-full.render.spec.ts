import { assembleFullSnapshot, SnapshotReaderBag } from './seo-report-full.snapshot';
import { buildFullReportModel } from './seo-report-full.model';
import { renderFullReportPdf, resolvePageRefs } from './seo-report-full.render';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function fixtureBag(days: number): SnapshotReaderBag {
  return {
    customerId: '5', customerName: 'Khách giả', period: '2026-11', closedAt: '2026-12-01T01:00:00.000Z',
    monthly: {
      kpis: { '7': 120, '8': 4000 }, previousKpis: { '7': 100, '8': 3000 },
      gscDaily: Array.from({ length: days }, (_, index) => ({ day: `2026-11-${String(index + 1).padStart(2, '0')}`, clicks: index + 1, impressions: 10, position: 5 })),
      cwv: [], issues: [],
    } as never,
    monthlyReason: null,
    indexing: {
      customerId: '5', period: '2026-11', flagOn: true, sitemapUrlCount: 100, sitemapUrlReason: null, submittedUrlCount: 100,
      sitemapXmlUrlCount: 80, inspectedUrlCount: 40, indexedUrlCount: 20, indexRate: 0.5, reportIndexRate: 0.5,
      reportIndexRateDisplay: '50% (đã kiểm 40/80 URL sitemap)', reportIndexRateLabel: 'đã kiểm 40/80 URL sitemap',
      inspectionRatio: 0.5, inspectionProgress: 'đã kiểm 40/80 URL sitemap', notIndexedByReason: { 'Discovered': 20 },
      knownUrlCount: null, knownUrlReason: null, sourceStatus: 'ok', sourceReason: '', daily: [], rows: [],
      sitemapCompare: [{ source: 'Sitemaps API', urlCount: 100, asOf: null }],
    },
    indexingReason: null,
    ga4: { flagOn: true, period: '2026-11', synced: true, reason: null, channels: [{ channel: 'Organic Search', sessions: 36, engagedSessions: 10, engagementRate: 0.4, eventCount: 2, keyEvents: 1 }], channelTotals: { sessions: 36, engagedSessions: 10, engagementRate: 0.4, eventCount: 2, keyEvents: 1 }, propertyTotals: { sessions: 36, engagedSessions: 10, engagementRate: 0.4, eventCount: 2, keyEvents: 1 }, reconciled: true, reconcileNote: null, previousPropertySessions: 40, sessionsChangeLabel: '+0%' },
    content: { flagOn: true, period: '2026-11', plannedCount: 16, plannedReason: null, publishedCount: 12, publishedReason: null, indexedCount: 8, indexedReason: null, articlesWithoutIndexData: 0, articles: [], audit: [{ url: 'https://example.test/a', qualityScore: 70 }], auditReason: null, plan: null, manualLabel: null },
    manuals: [], manualsReason: null,
    profiles: { comparison: [{ domain: 'doi-thu.test' }], reason: null }, profilesReason: null,
    backlinks: { rows: [{ role: 'client', backlinks: 12, referring_domains: 4, domain_rank: 18 }], reason: null }, backlinksReason: null,
    metrics: { clientDomain: 'khach.test', gaps: [], traffic: [{ domain: 'khach.test', estimated_traffic: 15 }], ranks: [{ client_domain: 'khach.test' }], gapReason: null, trafficReason: null }, metricsReason: null,
    mapping: { approved: [{ keyword: 'seo' }], reason: null }, mappingReason: null,
    trends: { snapshot: { compare_period_label: 'tháng 11/2025' }, reason: null }, trendsReason: null,
    depth: { top10: 2, top100: 5, reason: null }, depthReason: null,
    ai: { gscAi: { siteImpressions: 44, reason: null }, aiOverview: { checkedQueries: 6, reason: null }, wf05: { reason: null, engines: [{ engine: 'openai', results: 4, brandMentioned: 2, ownDomainCited: 1 }] } },
    aiReason: null,
    narrativeText: null, narrativeApproved: false, narrativeUnverified: [],
    acceptance: [],
  };
}

function pdfText(buffer: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'seo-gd4-pdf-'));
  const file = join(dir, 'report.pdf');
  writeFileSync(file, buffer);
  const parserPath = join(__dirname, '../../node_modules/pdf-parse/dist/pdf-parse/cjs/index.cjs');
  const script = `
    const { PDFParse } = require(${JSON.stringify(parserPath)});
    const { readFileSync } = require('fs');
    (async () => {
      const parser = new PDFParse({ data: readFileSync(process.argv[1]) });
      const text = await parser.getText();
      process.stdout.write(text.text || '');
      await parser.destroy();
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  return execFileSync(process.execPath, ['-e', script, file], { encoding: 'utf8' });
}

describe('full report PDF', () => {
  it('renders chapters 01-09 in Vietnamese on a 16:9 page and stays deterministic', async () => {
    const snapshot = assembleFullSnapshot(fixtureBag(3));
    const original = global.fetch;
    global.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const first = await renderFullReportPdf(snapshot, { official: false, limits: [{ ruleCode: 'CL2', level: 'warn', passed: false, message: 'Tổng kênh GA4 lệch.' }] });
      const second = await renderFullReportPdf(snapshot, { official: false, limits: [{ ruleCode: 'CL2', level: 'warn', passed: false, message: 'Tổng kênh GA4 lệch.' }] });
      expect(first.buffer.subarray(0, 4).toString()).toBe('%PDF');
      expect(createHash('sha256').update(first.buffer).digest('hex')).toBe(createHash('sha256').update(second.buffer).digest('hex'));
      const text = pdfText(first.buffer);
      expect(first.buffer.toString('latin1')).toContain('/MediaBox [0 0 1280 720]');
      expect(text).toContain('Báo cáo SEO & GEO');
      expect(text).toContain('Mục lục');
      expect(text).toContain('Tỷ lệ index');
      expect(text).toContain('đã kiểm 40/80 URL sitemap');
      expect(text).toContain('BẢN NHÁP');
      expect(text).toContain('Chưa có dữ liệu');
      expect(text).toContain('Nguồn:');
      expect(text).toContain('Giới hạn dữ liệu');
      expect(text).toContain('CL2');
      expect(text).toContain('15');
      expect(text).toContain('openai');
      expect(text).toContain('https://example.test/a');
      expect(text).toContain('Nguồn: —');
      expect(text).toMatch(/10\. Mục tiêu và KPI[\s\S]{0,240}Nguồn: —/);
      const model = buildFullReportModel(snapshot);
      for (const item of model.chapters.flatMap((chapter) => chapter.items).filter((row) => row.status === 'ok')) {
        expect(text).toContain(String(item.display));
      }
      for (const key of ['gsc_clicks', 'organic_sessions', 'planned', 'kpi12']) {
        const item = model.chapters.flatMap((chapter) => chapter.items).find((row) => row.key === key);
        expect(text).toContain(String(item?.display));
      }
      expect(first.pageMap['ref:ch01']).toBeGreaterThan(1);
      expect(resolvePageRefs('{{ref:ch03}}', first.pageMap)).toBe(`trang ${first.pageMap['ref:ch03']}`);
      const physicalPages = first.buffer.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? [];
      expect(physicalPages).toHaveLength(first.pageCount);
      expect(text).toContain(`Trang ${first.pageCount}`);
      expect(text).not.toContain(`Trang ${first.pageCount + 1}`);
    } finally {
      global.fetch = original;
    }
  });

  function pages(text: string): string[] {
    return text.split(/-- \d+ of \d+ --/);
  }

  it('fits chapter 07 on one page and lists the tables it reads', async () => {
    const pdf = await renderFullReportPdf(assembleFullSnapshot(fixtureBag(3)), { official: false });
    expect(pdf.pageMap['ref:ch08']).toBe(pdf.pageMap['ref:ch07'] + 1);
    const page = pages(pdfText(pdf.buffer))[pdf.pageMap['ref:ch07'] - 1].replace(/\s+/g, ' ');
    expect(page).toContain('Kế hoạch thu hẹp khoảng cách');
    expect(page).toContain('Nguồn: MH12 · seo_backlink_snapshots; MH13 · seo_competitor_traffic_snapshots, seo_keyword_gap; MH14 · seo_ai_overview_checks');
    expect(page).not.toContain('seo_competitor_profiles');
  });

  it('keeps each item whole and the chapter source with the last item across page breaks', async () => {
    const bag = fixtureBag(3);
    const engines = Array.from({ length: 24 }, (_, index) => ({ engine: `engine${index}x`, results: 4, brandMentioned: 2, ownDomainCited: 1 }));
    bag.ai = { ...(bag.ai as object), wf05: { reason: null, engines } };
    const pdf = await renderFullReportPdf(assembleFullSnapshot(bag), { official: false });
    expect(pdf.pageMap['ref:ch10']).toBeGreaterThan(pdf.pageMap['ref:ch09'] + 1);
    const all = pages(pdfText(pdf.buffer));
    for (const { engine } of engines) {
      const page = all.find((text) => text.includes(`WF05 ${engine}`)) ?? '';
      expect(page).toContain(`${engine}: 4 kết quả`);
    }
    const lastPage = all[pdf.pageMap['ref:ch10'] - 2];
    expect(lastPage).toContain('WF05 engine23x');
    expect(lastPage).toContain('seo_agent_geo_results');
  });

  it('updates table of contents page numbers when chapter length changes', async () => {
    const shortPdf = await renderFullReportPdf(assembleFullSnapshot(fixtureBag(2)), { official: true });
    const longBag = fixtureBag(2);
    longBag.content = {
      ...(longBag.content as object),
      audit: Array.from({ length: 40 }, (_, index) => ({ qualityScore: 60, url: `https://example.test/${index}` })),
    } as never;
    const longPdf = await renderFullReportPdf(assembleFullSnapshot(longBag), { official: true });
    const shortText = pdfText(shortPdf.buffer);
    const longText = pdfText(longPdf.buffer);
    expect(shortText).toContain(`trang ${shortPdf.pageMap['ref:ch08']}`);
    expect(longText).toContain(`trang ${longPdf.pageMap['ref:ch08']}`);
    expect(shortText).not.toContain('BẢN NHÁP');
  });
});
