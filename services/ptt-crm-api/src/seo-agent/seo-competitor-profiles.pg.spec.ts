import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoCompetitorProfilesRepository } from './seo-competitor-profiles.repository';
import { SeoCompetitorProfilesService } from './seo-competitor-profiles.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';

const url = process.env.SEO_REPORT_TEST_DATABASE_URL;
const OPEN = { restricted: false, allowedClientIds: [] as string[] };

(url ? describe : describe.skip)('GĐ2-A competitor profile SQL', () => {
  let pool: Pool;
  const config = { databaseUrl: url } as AppConfigService;
  let repo: SeoCompetitorProfilesRepository;
  let monthly: SeoMonthlyReportRepository;
  let service: SeoCompetitorProfilesService;
  const previous = process.env.SEO_COMPETITOR_ENABLED;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query(`DELETE FROM seo_competitor_profiles WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'gd2a.example'`);
    await pool.query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, competitors)
       VALUES (5, 'gd2a.example', 'https://gd2a.example/', $1::jsonb)`,
      [JSON.stringify([{ name: 'Rival', domain: 'rival-gd2a.test' }, { name: 'Other', domain: 'other-gd2a.test' }])],
    );
    repo = new SeoCompetitorProfilesRepository(config);
    monthly = new SeoMonthlyReportRepository(config);
    service = new SeoCompetitorProfilesService(repo, monthly);
    process.env.SEO_COMPETITOR_ENABLED = '1';
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.SEO_COMPETITOR_ENABLED;
    else process.env.SEO_COMPETITOR_ENABLED = previous;
    await pool.query(`DELETE FROM seo_competitor_profiles WHERE customer_id = 5`);
    await pool.query(`DELETE FROM seo_agent_sites WHERE customer_id = 5 AND domain = 'gd2a.example'`);
    await repo.onModuleDestroy();
    await monthly.onModuleDestroy();
    await pool.end();
  });

  it('imports pending profiles, keeps an edited row, and matches the report reader', async () => {
    const imported = await service.importFromSite('5', OPEN, 'seo@ptt.test');
    expect(imported.created).toBe(2);
    const rival = imported.rows.find((item) => item.domain === 'rival-gd2a.test');
    expect(rival?.approval_status).toBe('pending');
    expect(rival?.entered_by).toBe('seo@ptt.test');
    expect(rival?.entered_at).toBeTruthy();
    await service.update(rival!.id, { notes: 'đã sửa', competitor_group: 'gián tiếp' }, OPEN, 'seo@ptt.test');
    const again = await service.importFromSite('5', OPEN, 'seo@ptt.test');
    expect(again.created).toBe(0);
    const kept = again.rows.find((item) => item.domain === 'rival-gd2a.test');
    expect(kept?.notes).toBe('đã sửa');
    expect(kept?.competitor_group).toBe('gián tiếp');
    await service.decide(kept!.id, 'approved', OPEN, 'mkl@ptt.test', 'mkl');
    const screen = await service.readForCustomer('5', '2026-12', OPEN);
    const report = await service.readProfilesForReport('5', '2026-12', OPEN);
    expect(report.comparison).toEqual(screen.comparison);
    expect(screen.comparison.map((item) => item.domain)).toEqual(['rival-gd2a.test']);
    expect(screen.rows.some((item) => item.domain === 'other-gd2a.test' && item.approval_status === 'pending')).toBe(true);
  });
});
