import { readFileSync } from 'fs';
import { join } from 'path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SeoReportInputsService } from './seo-report-inputs.service';
import { seoReportManualInputsEnabled } from './seo-report-inputs.flag';

const OPEN = { restricted: false, allowedClientIds: [] };

describe('SEO report manual inputs flag', () => {
  const previous = process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;
    else process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = previous;
  });

  it('defaults off', () => {
    delete process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;
    expect(seoReportManualInputsEnabled()).toBe(false);
  });

  it('refuses reads while the flag is off', async () => {
    delete process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;
    const service = new SeoReportInputsService({} as never, {} as never);
    await expect(service.listManualInputs({ customerId: '5' }, OPEN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not import external SEO clients', () => {
    for (const file of ['seo-report-inputs.service.ts', 'seo-report-inputs.repository.ts', 'seo-monthly-report.repository.ts']) {
      const imports = readFileSync(join(__dirname, file), 'utf8').split('\n').filter((line) => line.startsWith('import ')).join('\n');
      expect(imports).not.toMatch(/seo-gsc|ga4|pagespeed|dataforseo|openai/i);
    }
    const monthly = readFileSync(join(__dirname, 'seo-monthly-report.repository.ts'), 'utf8');
    expect(monthly).not.toContain('seo_report_manual_inputs');
  });
});

describe('SEO report manual inputs approval', () => {
  const previous = process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;

  beforeEach(() => {
    process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = '1';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;
    else process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = previous;
  });

  it('shows Chưa có dữ liệu when nothing was entered', () => {
    const service = new SeoReportInputsService({} as never, {} as never);
    expect(service.displayManualInputs([])).toEqual({ label: 'Chưa có dữ liệu', reason: 'chưa nhập', rows: [] });
  });

  it('sends a GĐ2 CSV approval through the Trends snapshot path', async () => {
    const calls: string[] = [];
    const service = new SeoReportInputsService(
      { getManualInput: async () => ({ id: '11111111-1111-4111-8111-111111111111', customer_id: '5', input_type: 'trends_csv' }) } as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [{ clientId: null }] }) } as never,
      { decideCsv: async () => { calls.push('trends'); return { id: '11111111-1111-4111-8111-111111111111', approval_status: 'approved' }; } } as never,
    );
    const row = await service.decideManualInput('11111111-1111-4111-8111-111111111111', 'approved', OPEN, 'ceo@example.test', 'ceo');
    expect(calls).toEqual(['trends']);
    expect(row.approval_status).toBe('approved');
  });

  it('rejects an Account Manager approval', async () => {
    const service = new SeoReportInputsService(
      { getManualInput: async () => ({ id: '11111111-1111-4111-8111-111111111111', customer_id: '5' }) } as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [] }) } as never,
    );
    await expect(
      service.decideManualInput('11111111-1111-4111-8111-111111111111', 'approved', OPEN, 'am@example.test', 'acm'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps pending rows on the screen and feeds only approved rows to the report reader', async () => {
    const pending = {
      id: '11111111-1111-4111-8111-111111111111',
      customer_id: '5',
      period: '2026-11',
      input_type: 'gsc_page_indexing',
      value_json: { indexed: 3 },
      file_name: 'page-indexing.csv',
      note: '',
      entered_by: 'seo@example.test',
      entered_at: '2026-12-01T00:00:00.000Z',
      updated_by: 'seo@example.test',
      updated_at: '2026-12-01T00:00:00.000Z',
      approval_status: 'pending',
      approved_by: null,
      approved_at: null,
    };
    const approved = { ...pending, id: '22222222-2222-4222-8222-222222222222', approval_status: 'approved', approved_by: 'ceo@example.test', approved_at: '2026-12-02T00:00:00.000Z', value_json: { indexed: 8 } };
    const service = new SeoReportInputsService(
      { listManualInputs: async () => [pending, approved] } as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [{ id: 's', domain: 'example.vn', clientId: 'c1', projectId: null }] }) } as never,
    );
    const screen = await service.listManualInputs({ customerId: '5', period: '2026-11' }, OPEN);
    const report = await service.readManualInputsForReport('5', '2026-11', OPEN);
    expect(screen).toHaveLength(2);
    expect(report).toEqual([screen[1]]);
    expect(screen[0].manual_label).toBe('nhập tay');
    expect(report[0].value_json).toEqual({ indexed: 8 });
    expect(report[0].entered_by).toBe('seo@example.test');
  });

  it('reads stored rows while outbound network is blocked', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('unmocked_network')));
    const service = new SeoReportInputsService(
      { listManualInputs: async () => [] } as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [] }) } as never,
    );
    await expect(service.listManualInputs({ customerId: '5', period: '2026-11' }, OPEN)).resolves.toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
