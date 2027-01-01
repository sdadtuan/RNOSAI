import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoKeywordMappingRepository } from './seo-keyword-mapping.repository';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoRankDepthService } from './seo-rank-depth.service';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoTrendsService } from './seo-trends.service';

const url = process.env.SEO_REPORT_TEST_DATABASE_URL;
const OPEN = { restricted: false, allowedClientIds: [] as string[] };

(url ? describe : describe.skip)('GĐ2 mapping, trends, and rank depth on Postgres', () => {
  let pool: Pool;
  const config = { databaseUrl: url } as AppConfigService;
  const previousMapping = process.env.SEO_KEYWORD_MAPPING_ENABLED;
  const previousTrends = process.env.SEO_TRENDS_ENABLED;
  const previousDepth = process.env.SEO_RANK_DEPTH_100_ENABLED;
  let mapping: SeoKeywordMappingService;
  let trends: SeoTrendsService;
  let depth: SeoRankDepthService;
  let inputs: SeoReportInputsRepository;
  let monthly: SeoMonthlyReportRepository;
  let mappingRepo: SeoKeywordMappingRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query(`DELETE FROM seo_keyword_url_map WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_trends_snapshots WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_report_manual_inputs WHERE customer_id = 5 AND input_type = 'trends_csv'`);
    await pool.query(`DELETE FROM seo_agent_rank_history WHERE keyword LIKE 'gd2g-%'`);
    await pool.query(`DELETE FROM seo_agent_rank_keywords WHERE keyword LIKE 'gd2g-%'`);
    await pool.query(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'gd2g.example'`);
    const site = await pool.query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url) VALUES (5, 'gd2g.example', 'https://gd2g.example/') RETURNING id::text`,
    );
    await pool.query(
      `INSERT INTO seo_agent_rank_keywords (site_id, keyword, target_url, priority, active)
       VALUES ($1::uuid, 'gd2g-spa', 'https://gd2g.example/spa', 1, true)`,
      [site.rows[0].id],
    );
    mappingRepo = new SeoKeywordMappingRepository(config);
    monthly = new SeoMonthlyReportRepository(config);
    inputs = new SeoReportInputsRepository(config);
    mapping = new SeoKeywordMappingService(mappingRepo, monthly);
    trends = new SeoTrendsService(config, inputs, monthly);
    depth = new SeoRankDepthService(config, monthly);
    process.env.SEO_KEYWORD_MAPPING_ENABLED = '1';
    process.env.SEO_TRENDS_ENABLED = '1';
    process.env.SEO_RANK_DEPTH_100_ENABLED = '1';
  });

  afterAll(async () => {
    if (previousMapping === undefined) delete process.env.SEO_KEYWORD_MAPPING_ENABLED;
    else process.env.SEO_KEYWORD_MAPPING_ENABLED = previousMapping;
    if (previousTrends === undefined) delete process.env.SEO_TRENDS_ENABLED;
    else process.env.SEO_TRENDS_ENABLED = previousTrends;
    if (previousDepth === undefined) delete process.env.SEO_RANK_DEPTH_100_ENABLED;
    else process.env.SEO_RANK_DEPTH_100_ENABLED = previousDepth;
    await pool.query(`DELETE FROM seo_keyword_url_map WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_trends_snapshots WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_report_manual_inputs WHERE customer_id = 5 AND input_type = 'trends_csv'`);
    await pool.query(`DELETE FROM seo_agent_rank_history WHERE keyword LIKE 'gd2g-%'`);
    await pool.query(`DELETE FROM seo_agent_rank_keywords WHERE keyword LIKE 'gd2g-%'`);
    await pool.query(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'gd2g.example'`);
    await mappingRepo.onModuleDestroy();
    await monthly.onModuleDestroy();
    await inputs.onModuleDestroy();
    await trends.onModuleDestroy();
    await depth.onModuleDestroy();
    await pool.end();
  });

  it('suggests a rank target, rejects AM approval, and feeds only approved mapping to the report', async () => {
    const suggested = await mapping.suggest('5', '2026-12', OPEN, 'seo@ptt.test');
    const row = suggested.rows.find((item) => item.keyword === 'gd2g-spa');
    expect(row?.suggestion_source).toBe('rank_target');
    expect(row?.status).toBe('suggested');
    expect(row?.entered_by).toBe('seo@ptt.test');
    await mapping.confirm(row!.id, 'https://gd2g.example/spa', OPEN, 'seo@ptt.test');
    await expect(mapping.decide(row!.id, 'approved', OPEN, 'am@ptt.test', 'am')).rejects.toBeInstanceOf(ForbiddenException);
    await mapping.decide(row!.id, 'approved', OPEN, 'ceo@ptt.test', 'ceo');
    const blocked = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('network blocked')));
    const screen = await mapping.readForCustomer('5', '2026-12', OPEN);
    const report = await mapping.readMappingForReport('5', '2026-12', OPEN);
    expect(report.rows).toEqual(screen.approved);
    expect(report.rows[0]?.target_url).toBe('https://gd2g.example/spa');
    blocked.mockRestore();
  });

  it('rejects a Trends CSV without a comparison period and uses an approved CSV when DataForSEO fails', async () => {
    await expect(trends.importCsv({
      customer_id: '5', period: '2026-12', csv: 'keyword,value\nspa,10', compare_period_label: '',
    }, OPEN, 'seo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    const saved = await trends.importCsv({
      customer_id: '5', period: '2026-12', csv: 'keyword,value\nspa,10', compare_period_label: '2026-12 so với 2025-12',
    }, OPEN, 'seo@ptt.test');
    const failed = await trends.runJob({
      customerId: '5',
      period: '2026-12',
      keywords: ['spa'],
      env: { SEO_DATAFORSEO_LOGIN: 'fixture', SEO_DATAFORSEO_PASSWORD: 'fixture' },
      http: async () => ({ status: 500, headers: {}, body: 'fail' }),
    });
    expect(failed.status).toBe('lỗi nguồn');
    await trends.decideCsv(saved.id, 'approved', OPEN, 'mkl@ptt.test', 'mkl');
    const screen = await trends.readForCustomer('5', '2026-12', OPEN);
    const report = await trends.readTrendsForReport('5', '2026-12', OPEN);
    expect(report).toEqual(screen);
    expect(screen.snapshot?.compare_period_label).toBe('2026-12 so với 2025-12');
    expect(screen.snapshot?.manual_label).toBe('nhập tay');
    expect(screen.snapshot?.series).toEqual([{ keyword: 'spa', date: null, value: 10 }]);
  });

  it('does not count Top 100 until depth_used is 100, and matches the report reader', async () => {
    const tracked = await pool.query(
      `SELECT k.id::text AS tracked_id, k.site_id::text AS site_id
         FROM seo_agent_rank_keywords k
         JOIN seo_agent_sites s ON s.id = k.site_id
        WHERE s.domain = 'gd2g.example' AND k.keyword = 'gd2g-spa'`,
    );
    await pool.query(
      `INSERT INTO seo_agent_rank_history (site_id, tracked_id, keyword, rank_absolute, found_url, check_date, source, depth_used, top10)
       VALUES ($1::uuid, $2::uuid, 'gd2g-spa', 4, 'https://gd2g.example/spa', '2026-12-10', 'dataforseo', 30, '[]'::jsonb)`,
      [tracked.rows[0].site_id, tracked.rows[0].tracked_id],
    );
    const shallow = await depth.readForCustomer('5', '2026-12', OPEN);
    const shallowReport = await depth.readDepthForReport('5', '2026-12', OPEN);
    expect(shallowReport).toEqual(shallow);
    expect(shallow.top100).toBeNull();
    expect(shallow.top100Reason).toBe('độ sâu kiểm tra chưa đủ 100');
    await pool.query(`UPDATE seo_agent_rank_history SET depth_used = 100 WHERE keyword = 'gd2g-spa'`);
    const deep = await depth.readForCustomer('5', '2026-12', OPEN);
    expect(deep.top10).toBe(1);
    expect(deep.top100).toBe(1);
    expect(deep.rows[0].source).toBe('seo_agent_rank_history');
  });

  it('still counts Top 100 when keywords past the first 20 stay at depth 30', async () => {
    const site = await pool.query(`SELECT id::text FROM seo_agent_sites WHERE domain = 'gd2g.example'`);
    for (let index = 1; index <= 21; index += 1) {
      const keyword = `gd2g-extra-${String(index).padStart(2, '0')}`;
      const inserted = await pool.query(
        `INSERT INTO seo_agent_rank_keywords (site_id, keyword, target_url, priority, active)
         VALUES ($1::uuid, $2, 'https://gd2g.example/x', $3, true) RETURNING id::text`,
        [site.rows[0].id, keyword, index + 1],
      );
      await pool.query(
        `INSERT INTO seo_agent_rank_history (site_id, tracked_id, keyword, rank_absolute, found_url, check_date, source, depth_used, top10)
         VALUES ($1::uuid, $2::uuid, $3, 8, 'https://gd2g.example/x', '2026-12-11', 'dataforseo', $4, '[]'::jsonb)`,
        [site.rows[0].id, inserted.rows[0].id, keyword, index <= 19 ? 100 : 30],
      );
    }
    await pool.query(`UPDATE seo_agent_rank_history SET depth_used = 100, rank_absolute = 4 WHERE keyword = 'gd2g-spa'`);
    const screen = await depth.readForCustomer('5', '2026-12', OPEN);
    expect(screen.top100).toBe(20);
    expect(screen.top100Reason).toBeNull();
  });

  it('refuses rank depth for a customer outside the staff scope', async () => {
    await expect(
      depth.readForCustomer('5', '2026-12', { restricted: true, allowedClientIds: ['not-this-customer'] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

