import ExcelJS from 'exceljs';
import { ForbiddenException } from '@nestjs/common';
import { SeoAgentService } from './seo-agent.service';

describe('SEO export filters', () => {
  it('writes only rows that match the customer, status, and date window', async () => {
    const rows = [
      item('keep', '42', 'pending', 'schema_jsonld', '2026-12-10T02:00:00Z', '1'),
      item('other customer', '99', 'pending', 'schema_jsonld', '2026-12-10T02:00:00Z', '1'),
      item('rejected', '42', 'rejected', 'schema_jsonld', '2026-12-10T02:00:00Z', '1'),
      item('too early', '42', 'pending', 'schema_jsonld', '2026-12-01T02:00:00Z', '1'),
      item('other project', '42', 'pending', 'schema_jsonld', '2026-12-10T02:00:00Z', '8'),
    ];
    const service = new SeoAgentService({
      customerName: async () => 'PTT (nội bộ)',
      listItemsForExport: async () => rows,
    } as never);
    const buffer = await service.exportWorkbook({ restricted: false, allowedClientIds: [] }, {
      customerId: '42',
      seoProjectIds: ['1'],
      statuses: ['pending'],
      types: ['proposals'],
      from: '2026-12-06',
      to: '2026-12-13',
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    expect(workbook.getWorksheet('Tổng hợp')!.getCell('B5').value).toBe('PTT (nội bộ)');
    const titles = workbook.getWorksheet('Đề xuất')!.getSheetValues().flat().map(String);
    expect(titles).toContain('keep');
    expect(titles).not.toContain('other customer');
    expect(titles).not.toContain('rejected');
    expect(titles).not.toContain('too early');
    expect(titles).not.toContain('other project');
  });

  it('checks the staff scope before looking up the customer name', async () => {
    const service = new SeoAgentService({
      searchCustomers: async () => [],
      customerName: async () => { throw new Error('looked up'); },
    } as never);
    await expect(service.exportWorkbook({ restricted: true, allowedClientIds: ['client-1'] }, { customerId: '42' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});

function item(title: string, customerId: string, status: string, proposalType: string, createdAt: string, projectId: string) {
  return {
    id: title,
    customer_id: customerId,
    client_id: null,
    project_id: null,
    site_id: null,
    domain: 'pttstore.com',
    project_name: 'pttstore',
    seo_project_id: projectId,
    proposal_type: proposalType,
    workflow_code: 'WF13',
    severity: 'info',
    title,
    status,
    payload_json: {},
    evidence_json: {},
    approval_id: null,
    expires_at: createdAt,
    decided_by: null,
    decided_at: null,
    decision_note: null,
    created_at: createdAt,
  };
}
