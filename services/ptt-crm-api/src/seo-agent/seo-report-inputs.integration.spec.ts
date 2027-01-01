import { readFileSync } from 'fs';
import { join } from 'path';
import { AppConfigService } from '../config/app-config.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoReportInputsService } from './seo-report-inputs.service';

const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const UP = readFileSync(join(SQL_ROOT, 'seo-report-gd1a.sql'), 'utf8');
const DOWN = readFileSync(join(SQL_ROOT, 'seo-report-gd1a-rollback.sql'), 'utf8');
const OPEN = { restricted: false, allowedClientIds: [] };
const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('seo report GĐ1-A storage', () => {
  const previous = process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;

  beforeAll(() => {
    process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = '1';
    jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('unmocked_network')));
  });

  afterAll(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;
    else process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = previous;
  });

  async function database() {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    const query = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.rows.length };
    };
    await pg.exec(`
      CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO crm_customers (id, name) VALUES (5, 'Khach mau');
      CREATE TABLE seo_agent_sites (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        domain TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE
      );
      INSERT INTO seo_agent_sites (customer_id, client_id, domain) VALUES (5, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'example.vn');
    `);
    await pg.exec(UP);
    await pg.exec(UP);
    const executor = { query, connect: async () => ({ query, release() {} }) };
    const config = { databaseUrl: 'postgres://unused' } as AppConfigService;
    const repo = new SeoReportInputsRepository(config);
    const monthly = new SeoMonthlyReportRepository(config);
    repo.useQueryExecutor(executor as never);
    monthly.useQueryExecutor(executor as never);
    return { pg, query, service: new SeoReportInputsService(repo, monthly) };
  }

  it('stores actor, time, approval and the manual label', async () => {
    const { pg, service } = await database();
    const created = await service.createManualInput(
      { customer_id: '5', period: '2026-11', input_type: 'gsc_page_indexing', value_json: { indexed: 4 }, file_name: 'page.csv', note: 'file xuất' },
      OPEN,
      'seo@example.test',
    );
    expect(created.entered_by).toBe('seo@example.test');
    expect(created.updated_by).toBe('seo@example.test');
    expect(created.entered_at).toBeTruthy();
    expect(created.manual_label).toBe('nhập tay');
    expect(created.approval_status).toBe('pending');

    const edited = await service.updateManualInput(created.id, { note: 'đã sửa', value_json: { indexed: 5 } }, OPEN, 'seo2@example.test');
    expect(edited.updated_by).toBe('seo2@example.test');
    expect(edited.approval_status).toBe('pending');
    expect(edited.approved_by).toBeNull();

    const approved = await service.decideManualInput(created.id, 'approved', OPEN, 'ceo@example.test', 'ceo');
    expect(approved.approval_status).toBe('approved');
    expect(approved.approved_by).toBe('ceo@example.test');
    expect(approved.approved_at).toBeTruthy();

    const screen = await service.listManualInputs({ customerId: '5', period: '2026-11', inputType: 'gsc_page_indexing' }, OPEN);
    const report = await service.readManualInputsForReport('5', '2026-11', OPEN);
    expect(screen).toHaveLength(1);
    expect(report).toHaveLength(1);
    expect(report[0].id).toBe(screen[0].id);
    expect(report[0].value_json).toEqual(screen[0].value_json);
    expect(report[0].approval_status).toBe('approved');
    expect(screen[0].value_json).toEqual({ indexed: 5 });

    await service.upsertSourceStatus({ customer_id: '5', period: '2026-11', source: 'ga4', status: 'chưa đồng bộ', reason: 'chưa chạy sync' }, OPEN);
    const sources = await service.listSourceStatus('5', '2026-11', OPEN);
    expect(sources[0]).toMatchObject({ source: 'ga4', status: 'chưa đồng bộ', reason: 'chưa chạy sync' });
    await pg.close();
  });

  it('applies the migration twice, rolls it back twice, and applies it again', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec('CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL);');
    await pg.exec(UP);
    await pg.exec(UP);
    const present = await pg.query<{ name: string | null }>(`SELECT to_regclass('public.seo_report_manual_inputs')::text AS name`);
    expect(present.rows[0].name).toBe('seo_report_manual_inputs');
    await pg.exec(DOWN);
    await pg.exec(DOWN);
    const gone = await pg.query<{ name: string | null }>(`SELECT to_regclass('public.seo_report_manual_inputs')::text AS name`);
    expect(gone.rows[0].name).toBeNull();
    await pg.exec(UP);
    const again = await pg.query<{ name: string | null }>(`SELECT to_regclass('public.seo_report_source_status')::text AS name`);
    expect(again.rows[0].name).toBe('seo_report_source_status');
    await pg.close();
  });
});
