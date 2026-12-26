import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoHttpResponse } from './seo-http';
import { toIntOrNull, toIntOrZero } from './seo-number.util';
import { parseRankCsv } from '../seo-ranks/seo-rank-csv';
import {
  SEO_AI_BENCHMARKS,
  runSeoAiBenchmarkOffline,
  scoreSeoAiBenchmark,
  seoAiBenchmarkLiveGuide,
} from './seo-ai-benchmark';
import {
  evaluateSeoAiBudget,
  seoAiBudgetDefaults,
  seoAiBudgetMessage,
} from './seo-ai-budget';
import { seoOpenAiKey, seoOpenAiAuthHeader } from './seo-openai-key';
import {
  ZERO_FABRICATED_NUMBERS_RULE,
  findFabricatedNumbers,
  withZeroFabricationGuard,
} from './seo-zero-fabricate';
import {
  isSerpBlockedError,
  serpFallbackResult,
  translateSeoJobError,
} from './seo-serp-fallback';
import { sanitizeRankAbsolute, shouldKeepPreviousRank } from './seo-rank-write';

const site: SeoSiteContext = {
  id: 'site-1',
  domain: 'pttstore.com',
  baseUrl: 'https://pttstore.com',
  sitemapUrl: 'https://pttstore.com/sitemap.xml',
  gscProperty: 'sc-domain:pttstore.com',
  industry: 'retail',
  brandNames: ['PTT Store'],
  brandDomains: ['pttstore.com'],
  competitors: [],
  ownerAuthorized: true,
  maxUrls: 20,
  name: 'PTT Store',
};

function emptyStore(): SeoWorkStore {
  return {
    pages: [],
    prompts: [],
    seeds: [{ keyword: 'áo thun nam' }],
    entity: null,
    auditCodes: [],
    issues: [],
    ranks: [{ keyword: 'áo thun nam', rank: 4, previous: 5 }],
    geo: [],
    proposalsPending: 0,
    customerName: 'PTT Store',
    knownPages: [],
    rankKeywords: [{
      id: 'kw-1',
      keyword: 'áo thun nam',
      targetUrl: 'https://pttstore.com/ao-thun',
      device: 'desktop',
      depth: 30,
      locationCode: 2704,
      languageCode: 'vi',
    }],
  };
}

const allow = () => ({ allow: true as const, warn: false });

describe('SEO UAT batch 5 WF09 integer guard and SERP fallback', () => {
  it('never lets empty, NaN, or float leak into an INT value', () => {
    expect(toIntOrNull('')).toBeNull();
    expect(toIntOrNull('   ')).toBeNull();
    expect(toIntOrNull(Number.NaN)).toBeNull();
    expect(toIntOrNull('NaN')).toBeNull();
    expect(toIntOrNull(12.7)).toBe(13);
    expect(toIntOrNull('8.2')).toBe(8);
    expect(toIntOrZero('')).toBe(0);
    expect(Number.isInteger(toIntOrNull(3.14))).toBe(true);
  });

  it('rejects a non-integer rank CSV position instead of writing a float', () => {
    const parsed = parseRankCsv('phrase,position,date\nao thun,5.5,2026-12-01\n');
    expect(parsed.rows).toHaveLength(0);
    expect(parsed.errors[0].error).toMatch(/số nguyên/i);
  });

  it('keeps the previous valid rank when the new SERP value is junk', () => {
    expect(sanitizeRankAbsolute('')).toBeNull();
    expect(sanitizeRankAbsolute(Number.NaN)).toBeNull();
    expect(sanitizeRankAbsolute(7.2)).toBe(7);
    expect(shouldKeepPreviousRank({ nextRank: null, previousRank: 4, blocked: true })).toBe(true);
    expect(shouldKeepPreviousRank({ nextRank: 0, previousRank: 4, blocked: true })).toBe(true);
    expect(shouldKeepPreviousRank({ nextRank: 6, previousRank: 4, blocked: false })).toBe(false);
  });

  it('turns serp_scrape_denied into a structured Vietnamese fallback without crashing', async () => {
    expect(isSerpBlockedError('serp_scrape_denied')).toBe(true);
    expect(isSerpBlockedError('marketplace_or_serp_denied')).toBe(true);
    const fallback = serpFallbackResult('serp_scrape_denied', [{ keyword: 'áo thun nam', previous: 4 }]);
    expect(fallback.status).toBe('ok');
    expect(fallback.output.serp_blocked).toBe(true);
    expect(fallback.output.persist).toEqual({ kind: 'ranks', rows: [] });
    expect(String(fallback.output.message_vi)).toMatch(/không cào Google|SERP/i);

    const result = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_DATAFORSEO_LOGIN: 'l', SEO_DATAFORSEO_PASSWORD: 'p' },
      budget: allow,
      http: async () => {
        throw new Error('serp_scrape_denied');
      },
    });
    expect(result.status).toBe('ok');
    expect(result.error).toBeUndefined();
    expect(result.output.serp_blocked).toBe(true);
    expect((result.output.persist as { rows: unknown[] }).rows).toEqual([]);
  });

  it('shows a Vietnamese staff message for WF09 failure codes', () => {
    expect(translateSeoJobError('serp_scrape_denied')).toMatch(/không cào|SERP|Google/i);
    expect(translateSeoJobError('invalid input syntax for type integer')).toMatch(/số nguyên|không hợp lệ/i);
    expect(translateSeoJobError('Bước lỗi: serp_scrape_denied')).toMatch(/không cào|SERP|Google/i);
  });
});

describe('SEO UAT batch 5 S5-13 key, budget, and zero fabricated numbers', () => {
  it('reads only SEO_OPENAI_API_KEY and never falls back to OPENAI_API_KEY', () => {
    expect(seoOpenAiKey({ SEO_OPENAI_API_KEY: 'seo-key', OPENAI_API_KEY: 'shared-key' })).toBe('seo-key');
    expect(seoOpenAiKey({ OPENAI_API_KEY: 'shared-key' })).toBe('');
    expect(seoOpenAiAuthHeader({ SEO_OPENAI_API_KEY: 'seo-key' })).toBe('Bearer seo-key');
    expect(seoOpenAiKey({ SEO_OPENAI_API_KEY: '  seo-key  ' })).toBe('seo-key');
  });

  it('hard-blocks OpenAI at the default 50 USD monthly cap', () => {
    const defaults = seoAiBudgetDefaults({});
    expect(defaults.monthlyCapUsd).toBe(50);
    expect(defaults.dailyAlertUsd).toBe(5);
    const blocked = evaluateSeoAiBudget({ monthlyUsd: 49.99, dailyUsd: 1, nextCostUsd: 0.02, env: {} });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toBe('monthly_cap');
    expect(seoAiBudgetMessage(blocked)).toMatch(/50 USD\/tháng/);
    const allowed = evaluateSeoAiBudget({ monthlyUsd: 10, dailyUsd: 1, nextCostUsd: 0.02, env: {} });
    expect(allowed.allow).toBe(true);
  });

  it('alerts at 50% and 80% of the monthly cap and when daily spend exceeds 5 USD', () => {
    const half = evaluateSeoAiBudget({ monthlyUsd: 25, dailyUsd: 1, nextCostUsd: 0, env: {} });
    expect(half.alerts).toContain('monthly_50');
    const eighty = evaluateSeoAiBudget({ monthlyUsd: 40, dailyUsd: 1, nextCostUsd: 0, env: {} });
    expect(eighty.alerts).toContain('monthly_80');
    const daily = evaluateSeoAiBudget({ monthlyUsd: 10, dailyUsd: 5.01, nextCostUsd: 0, env: {} });
    expect(daily.alerts).toContain('daily_5');
    expect(daily.allow).toBe(true);
  });

  it('adds the zero-fabricated-numbers rule and rejects invented figures', () => {
    const prompt = withZeroFabricationGuard('Viết nhận xét.');
    expect(prompt).toContain(ZERO_FABRICATED_NUMBERS_RULE);
    expect(findFabricatedNumbers('Tháng này có 128 click.', { clicks: 128 })).toEqual([]);
    expect(findFabricatedNumbers('Tháng này có 999 click.', { clicks: 128 })).toEqual(['999']);
    expect(findFabricatedNumbers('CTR chưa có dữ liệu.', { ctr: null })).toEqual([]);
  });
});

describe('SEO UAT batch 5 offline AI benchmark', () => {
  it('covers 10 SEO staff scenarios and scores useful answers with zero fabricated numbers', () => {
    expect(SEO_AI_BENCHMARKS).toHaveLength(10);
    const report = runSeoAiBenchmarkOffline();
    expect(report.mode).toBe('offline');
    expect(report.results).toHaveLength(10);
    expect(report.useful).toBeGreaterThanOrEqual(8);
    expect(report.fabricated).toBe(0);
    expect(report.pass).toBe(true);
    for (const row of report.results) {
      expect(row.schemaOk).toBe(true);
      expect(row.fabricatedNumbers).toEqual([]);
    }
  });

  it('fails a scenario that invents a number missing from context', () => {
    const scored = scoreSeoAiBenchmark(SEO_AI_BENCHMARKS[8], {
      answer: 'GSC chưa kết nối nhưng traffic tăng 42%.',
      missing: ['GSC'],
    });
    expect(scored.fabricatedNumbers).toContain('42');
    expect(scored.useful).toBe(false);
  });

  it('documents the live pilot gate without calling OpenAI', () => {
    const guide = seoAiBenchmarkLiveGuide();
    expect(guide).toMatch(/SEO_OPENAI_API_KEY/);
    expect(guide).toMatch(/>= 8\/10/);
    expect(guide).toMatch(/0 số liệu bịa/);
    expect(guide).toMatch(/pttstore\.com/);
  });
});

describe('SEO UAT batch 5 rank persist payload stays integer', () => {
  it('writes a rounded integer rank from a float DataForSEO payload', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: emptyStore(),
      env: { SEO_DATAFORSEO_LOGIN: 'l', SEO_DATAFORSEO_PASSWORD: 'p' },
      budget: allow,
      http: async (): Promise<SeoHttpResponse> => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          tasks: [{
            result: [{
              cost: 0.02,
              items: [{ type: 'organic', rank_absolute: 6.4, url: 'https://pttstore.com/ao-thun' }],
            }],
          }],
        }),
      }),
    });
    expect(result.status).toBe('ok');
    const rows = (result.output.persist as { rows: Array<{ rankAbsolute: number | null }> }).rows;
    expect(rows[0].rankAbsolute).toBe(6);
    expect(Number.isInteger(rows[0].rankAbsolute)).toBe(true);
  });
});
