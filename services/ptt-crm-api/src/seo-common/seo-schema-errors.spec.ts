import {
  BadRequestException,
  Controller,
  Get,
  INestApplication,
  Logger,
  UseFilters,
} from '@nestjs/common';
import { EXCEPTION_FILTERS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { SeoBiController } from '../seo-bi/seo-bi.controller';
import { SeoBiRepository } from '../seo-bi/seo-bi.repository';
import { SeoBiService } from '../seo-bi/seo-bi.service';
import { SeoCmsController } from '../seo-cms/seo-cms.controller';
import { SeoContentController } from '../seo-content/seo-content.controller';
import { SeoRanksController } from '../seo-ranks/seo-ranks.controller';
import { SeoReportsController } from '../seo-reports/seo-reports.controller';
import { SeoReportsRepository } from '../seo-reports/seo-reports.repository';
import { SeoStrategyController } from '../seo-strategy/seo-strategy.controller';
import { SeoTechnicalController } from '../seo-technical/seo-technical.controller';
import { SeoTechnicalService } from '../seo-technical/seo-technical.service';
import { AppConfigService } from '../config/app-config.service';
import { SeoSchemaErrorFilter } from './seo-schema-error.filter';
import { isSeoSchemaError, seoSchemaErrorInfo } from './seo-schema-error.util';
import { settleSeoSections } from './seo-settle.util';

function pgError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

const missingTable = () => pgError('42P01', 'relation "seo_aeo.seo_cwv_snapshots" does not exist');
const missingColumn = () => pgError('42703', 'column "conversions" does not exist');

describe('isSeoSchemaError / seoSchemaErrorInfo', () => {
  it('matches only 42P01 and 42703', () => {
    expect(isSeoSchemaError(missingTable())).toBe(true);
    expect(isSeoSchemaError(missingColumn())).toBe(true);
    for (const code of ['23505', '22P02', '42601', '42883', '42P07', '08006', '57014']) {
      expect(isSeoSchemaError(pgError(code, 'x'))).toBe(false);
    }
    expect(isSeoSchemaError(new Error('boom'))).toBe(false);
    expect(isSeoSchemaError(null)).toBe(false);
    expect(isSeoSchemaError('42P01')).toBe(false);
    expect(isSeoSchemaError({ code: 42703 })).toBe(false);
  });

  it('extracts the object name and never the SQL', () => {
    expect(seoSchemaErrorInfo(missingTable())).toEqual({
      code: '42P01',
      object: 'seo_aeo.seo_cwv_snapshots',
    });
    expect(seoSchemaErrorInfo(missingColumn())).toEqual({ code: '42703', object: 'conversions' });
    expect(seoSchemaErrorInfo(pgError('42P01', 'weird'))).toEqual({ code: '42P01', object: null });
    expect(seoSchemaErrorInfo(pgError('23505', 'dup'))).toBeNull();
  });
});

describe('SeoSchemaErrorFilter over HTTP', () => {
  @Controller('t')
  @UseFilters(SeoSchemaErrorFilter)
  class ProbeController {
    @Get('table') table(): never {
      throw missingTable();
    }
    @Get('column') column(): never {
      throw missingColumn();
    }
    @Get('unique') unique(): never {
      throw pgError('23505', 'duplicate key value violates unique constraint "secret_idx"');
    }
    @Get('syntax') syntax(): never {
      throw pgError('42601', 'syntax error at or near "FROM"');
    }
    @Get('plain') plain(): never {
      throw new Error('kaboom');
    }
    @Get('http') http(): never {
      throw new BadRequestException('bad input');
    }
  }

  let app: INestApplication;
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('42P01 -> 503 seo_schema_not_ready with object name only', async () => {
    const res = await request(app.getHttpServer()).get('/t/table').expect(503);
    expect(res.body).toMatchObject({
      statusCode: 503,
      error: 'seo_schema_not_ready',
      pg_code: '42P01',
      object: 'seo_aeo.seo_cwv_snapshots',
    });
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|FROM/i);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('relation "seo_aeo.seo_cwv_snapshots" does not exist'));
  });

  it('42703 -> 503 seo_schema_not_ready', async () => {
    const res = await request(app.getHttpServer()).get('/t/column').expect(503);
    expect(res.body).toMatchObject({ error: 'seo_schema_not_ready', pg_code: '42703', object: 'conversions' });
  });

  it.each(['unique', 'syntax', 'plain'])('other error "%s" stays a plain 500 and is logged in full', async (path) => {
    const res = await request(app.getHttpServer()).get(`/t/${path}`).expect(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
    // Nest's default handler logs unknown errors with the stack.
    expect(errorLog).toHaveBeenCalled();
    const logged = errorLog.mock.calls.map((c) => String(c[0]) + String(c[1] ?? '')).join('\n');
    expect(logged).not.toContain('seo_schema_not_ready');
  });

  it('HttpException keeps its status and body', async () => {
    const res = await request(app.getHttpServer()).get('/t/http').expect(400);
    expect(res.body).toEqual({ statusCode: 400, message: 'bad input', error: 'Bad Request' });
  });
});

describe('SeoSchemaErrorFilter is attached to the SEO controllers', () => {
  it.each([
    ['SeoTechnicalController', SeoTechnicalController],
    ['SeoReportsController', SeoReportsController],
    ['SeoBiController', SeoBiController],
    ['SeoStrategyController', SeoStrategyController],
    ['SeoRanksController', SeoRanksController],
    ['SeoCmsController', SeoCmsController],
    ['SeoContentController', SeoContentController],
  ])('%s', (_name, controller) => {
    expect(Reflect.getMetadata(EXCEPTION_FILTERS_METADATA, controller)).toContain(SeoSchemaErrorFilter);
  });
});

describe('settleSeoSections', () => {
  it('keeps healthy sections, defaults schema-broken ones and lists them in degraded', async () => {
    const { data, degraded } = await settleSeoSections(
      { a: Promise.resolve(1), b: Promise.reject(missingColumn()), c: Promise.resolve('x') },
      { a: 0, b: 7, c: '' },
    );
    expect(data).toEqual({ a: 1, b: 7, c: 'x' });
    expect(degraded).toEqual([{ section: 'b', pg_code: '42703', object: 'conversions' }]);
  });

  it('rethrows a non-schema error even if other sections are fine', async () => {
    const boom = pgError('23505', 'dup');
    await expect(
      settleSeoSections({ a: Promise.resolve(1), b: Promise.reject(boom) }, { a: 0, b: 0 }),
    ).rejects.toBe(boom);
  });

  it('prefers the non-schema error when schema and real errors mix', async () => {
    const boom = new Error('real bug');
    await expect(
      settleSeoSections(
        { a: Promise.reject(missingTable()), b: Promise.reject(boom) },
        { a: 0, b: 0 },
      ),
    ).rejects.toBe(boom);
  });

  it('rethrows the schema error when every section failed (so the filter answers 503)', async () => {
    const first = missingTable();
    await expect(
      settleSeoSections(
        { a: Promise.reject(first), b: Promise.reject(missingColumn()) },
        { a: 0, b: 0 },
      ),
    ).rejects.toBe(first);
  });
});

describe('SeoReportsRepository.dashboard', () => {
  function repoWith(query: jest.Mock): SeoReportsRepository {
    const repo = new SeoReportsRepository({} as AppConfigService);
    (repo as unknown as { pool: unknown }).pool = { query, end: jest.fn() };
    return repo;
  }

  it('aeo coverage no longer compares boolean with integer', async () => {
    const query = jest.fn(async (_sql: string) => ({ rows: [{ total: '4', visible: '1' }] }));
    const out = await repoWith(query).dashboard(5, 'aeo');
    const sql = String(query.mock.calls[0][0]);
    expect(sql).toContain('COALESCE(m.brand_visible, false)');
    expect(sql).not.toMatch(/brand_visible,\s*0\)/);
    expect(out.aeo).toMatchObject({ total: 4, visible: 1, coverage_pct: 25 });
  });

  it('executive: one missing table degrades that section only', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('seo_sync_runs')) throw pgError('42P01', 'relation "seo_aeo.seo_sync_runs" does not exist');
      return { rows: [{ total: '0', visible: '0', c: '3', clicks: '10', impressions: '100' }] };
    });
    const out = await repoWith(query).dashboard(5, 'executive');
    expect(out.degraded).toEqual([
      { section: 'sync_runs_recent', pg_code: '42P01', object: 'seo_aeo.seo_sync_runs' },
    ]);
    expect(out.sync_runs_recent).toEqual([]);
    expect(out.critical_issues).toBe(3);
    expect(out.aeo).toBeDefined();
  });

  it('executive: healthy database has no degraded key', async () => {
    const query = jest.fn(async () => ({ rows: [{ total: '0', visible: '0', c: '0', clicks: '0', impressions: '0' }] }));
    const out = await repoWith(query).dashboard(5, 'executive');
    expect(out).not.toHaveProperty('degraded');
  });

  it('executive: a non-schema SQL error is rethrown, not hidden', async () => {
    const boom = pgError('22P02', 'invalid input syntax for type integer');
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('seo_content')) throw boom;
      return { rows: [{ total: '0', visible: '0', c: '0', clicks: '0', impressions: '0' }] };
    });
    await expect(repoWith(query).dashboard(5, 'executive')).rejects.toBe(boom);
  });

  it('executive: every section missing -> schema error is rethrown (503 via filter)', async () => {
    const query = jest.fn(async () => {
      throw missingTable();
    });
    await expect(repoWith(query).dashboard(5, 'executive')).rejects.toMatchObject({ code: '42P01' });
  });
});

describe('SeoBiRepository.collectDailyFacts', () => {
  it('visibility query uses a boolean COALESCE', async () => {
    const sqls: string[] = [];
    const query = jest.fn(async (sql: string) => {
      sqls.push(sql);
      return { rows: [{ id: 1, customer_id: 1, c: '0', clicks: '0', impressions: '0', t: '0', v: '0' }] };
    });
    const repo = new SeoBiRepository({} as AppConfigService);
    (repo as unknown as { pool: unknown }).pool = { query, end: jest.fn() };
    await repo.collectDailyFacts('2026-12-17').catch(() => undefined);
    const visible = sqls.find((s) => s.includes('brand_visible'));
    expect(visible).toBeDefined();
    expect(visible).toContain('COALESCE(m.brand_visible, false)');
    expect(visible).not.toMatch(/brand_visible,\s*0\)/);
  });
});

describe('SeoBiService.attribution', () => {
  const summary = { customer_id: 5, days: 28, sessions: 1, users: 1, conversions: 0, revenue: 0, landing_pages: 1, revenue_per_session: 0, conversion_rate: 0 };

  it('returns both parts when healthy', async () => {
    const repo = {
      attributionSummary: jest.fn().mockResolvedValue(summary),
      topOrganicLandingPages: jest.fn().mockResolvedValue([{ landing_page: '/a', sessions: 1 }]),
    };
    const out = await new SeoBiService(repo as unknown as SeoBiRepository, {} as never).attribution(5, 28);
    expect(out).toMatchObject({ ok: true, summary, top_landing_pages: [{ landing_page: '/a' }] });
    expect(out).not.toHaveProperty('degraded');
  });

  it('only top pages broken -> summary kept, degraded lists top_landing_pages', async () => {
    const repo = {
      attributionSummary: jest.fn().mockResolvedValue(summary),
      topOrganicLandingPages: jest.fn().mockRejectedValue(missingColumn()),
    };
    const out = await new SeoBiService(repo as unknown as SeoBiRepository, {} as never).attribution(5, 28);
    expect(out.summary).toEqual(summary);
    expect(out.top_landing_pages).toEqual([]);
    expect(out).toMatchObject({ degraded: [{ section: 'top_landing_pages', pg_code: '42703', object: 'conversions' }] });
  });

  it('both broken on the schema -> rejects with the pg error (503 via filter)', async () => {
    const repo = {
      attributionSummary: jest.fn().mockRejectedValue(missingColumn()),
      topOrganicLandingPages: jest.fn().mockRejectedValue(missingColumn()),
    };
    await expect(
      new SeoBiService(repo as unknown as SeoBiRepository, {} as never).attribution(5, 28),
    ).rejects.toMatchObject({ code: '42703' });
  });

  it('non-schema error is rethrown', async () => {
    const boom = new Error('boom');
    const repo = {
      attributionSummary: jest.fn().mockRejectedValue(boom),
      topOrganicLandingPages: jest.fn().mockResolvedValue([]),
    };
    await expect(
      new SeoBiService(repo as unknown as SeoBiRepository, {} as never).attribution(5, 28),
    ).rejects.toBe(boom);
  });
});

describe('SeoTechnicalService.listCwv', () => {
  const make = (summary: jest.Mock, snaps: jest.Mock) =>
    new SeoTechnicalService({ cwvSummary: summary, listCwvSnapshots: snaps } as never);

  it('returns summary and snapshots', async () => {
    const out = await make(jest.fn().mockResolvedValue({ n: 1 }), jest.fn().mockResolvedValue([{ id: 1 }])).listCwv(5);
    expect(out).toEqual({ summary: { n: 1 }, snapshots: [{ id: 1 }] });
  });

  it('missing seo_cwv_snapshots rejects with the pg error (503 via filter)', async () => {
    await expect(
      make(jest.fn().mockRejectedValue(missingTable()), jest.fn().mockRejectedValue(missingTable())).listCwv(5),
    ).rejects.toMatchObject({ code: '42P01' });
  });

  it('non-schema error is rethrown unchanged', async () => {
    const boom = pgError('57014', 'canceling statement due to statement timeout');
    await expect(
      make(jest.fn().mockResolvedValue({}), jest.fn().mockRejectedValue(boom)).listCwv(5),
    ).rejects.toBe(boom);
  });
});
