import { ConflictException, Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentNodeRunner } from './seo-agent-node.runner';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';
import { sameWeeklyReportScope } from './seo-report.util';

const openScope = { restricted: false, allowedClientIds: [] as string[] };

function memoryService() {
  const rows: Array<{ id: string; itemId: string; customerId: string; periodFrom: string; projectIds: string[]; siteId: string | null }> = [];
  let n = 0;
  const service = new SeoAgentService({
    findWeeklyReport: async (customerId: string, periodFrom: string, projectIds: string[], siteId: string | null) => {
      const hit = rows.find((row) => row.customerId === customerId && row.periodFrom === periodFrom && sameWeeklyReportScope(
        { projectIds: row.projectIds, siteId: row.siteId },
        { projectIds, siteId },
      ));
      return hit ? { id: hit.id, itemId: hit.itemId } : null;
    },
    customerSites: async (_customerId: string, projectIds: string[]) => {
      if (projectIds.length) {
        return projectIds.map((id) => ({ id: `site-${id}`, domain: `${id}.test`, project_name: `Dự án ${id}`, client_id: null, seo_project_id: id }));
      }
      return [
        { id: 'site-a', domain: 'a.test', project_name: 'A', client_id: null, seo_project_id: null },
        { id: 'site-b', domain: 'b.test', project_name: 'B', client_id: null, seo_project_id: null },
      ];
    },
    customerName: async () => 'PTT',
    reportFacts: async () => ({ approved: 0, total: 0, pending: 0, alerts: [], avgPosition: null, top10: null, ranks: [], distribution: null }),
    approvalTtlHours: async () => null,
    insertReport: async (input: { customerId: string; periodFrom: string; kpis: { seo_project_ids: string[]; site_id: string | null } }) => {
      n += 1;
      const id = `report-${n}`;
      rows.push({
        id,
        itemId: `item-${n}`,
        customerId: input.customerId,
        periodFrom: input.periodFrom,
        projectIds: input.kpis.seo_project_ids,
        siteId: input.kpis.site_id,
      });
      return id;
    },
    insertItem: async () => `item-${n}`,
  } as never);
  return { service, rows };
}

describe('weekly report per project set', () => {
  it('creates one report per project in the same customer week and returns the existing id on rerun', async () => {
    const { service } = memoryService();
    const first = await service.generateReport({ customerId: '42', projectIds: ['8', '7'], week: '2026-W50' }, openScope);
    const second = await service.generateReport({ customerId: '42', projectIds: ['9'], week: '2026-W50' }, openScope);
    expect(first.id).not.toBe(second.id);
    await expect(service.generateReport({ customerId: '42', projectIds: ['7', '8'], week: '2026-W50' }, openScope)).rejects.toMatchObject({
      response: { error: 'report_exists', id: first.id },
    });
  });

  it('treats a repeated WF08 run for the same project as success', async () => {
    const reports = {
      generateReport: jest.fn().mockRejectedValue(new ConflictException({ error: 'report_exists', id: 'report-7', item_id: 'item-7' })),
    };
    const runner = new SeoAgentNodeRunner({
      loadStore: async () => ({ site: { id: 'site-1', customer_id: '42', domain: 'a.test', base_url: 'https://a.test', project_name: 'A' } }),
      customerSites: async () => [{ id: 'site-1', domain: 'a.test', project_name: 'A', client_id: null, seo_project_id: '7' }],
    } as never, {} as never, undefined as never, undefined, reports as never);
    const result = await runner.run({
      nodeType: 'seo_weekly_report',
      nodeKey: 'work_1',
      config: { site_id: 'site-1' },
      timeoutMs: 1000,
      execution: { id: 'ex', customer_id: '42', project_id: null, client_id: null, context_json: {} },
    });
    expect(result.status).toBe('ok');
    expect(result.output.report_id).toBe('report-7');
    expect(result.output.seo_item_id).toBe('item-7');
  });

  it('gives each project-less site its own report and keeps a customer-wide report separate', async () => {
    const { service } = memoryService();
    const siteA = await service.generateReport({ customerId: '42', siteId: 'site-a', week: '2026-W50' }, openScope);
    const siteB = await service.generateReport({ customerId: '42', siteId: 'site-b', week: '2026-W50' }, openScope);
    const wide = await service.generateReport({ customerId: '42', week: '2026-W50' }, openScope);
    expect(new Set([siteA.id, siteB.id, wide.id]).size).toBe(3);
    await expect(service.generateReport({ customerId: '42', siteId: 'site-a', week: '2026-W50' }, openScope)).rejects.toMatchObject({
      response: { error: 'report_exists', id: siteA.id, item_id: siteA.item_id },
    });
  });
});

describe('approved report notification', () => {
  it('notifies the requester, the approver, and the customer owner once each', async () => {
    const created: string[] = [];
    const service = new SeoAgentService({
      customerOwnerStaffIds: async () => ['15'],
    } as never, undefined, undefined, undefined, {
      resolveUserId: async (id: string) => `uid:${id}`,
      create: async (input: { user_id: string; link_href: string }) => { created.push(`${input.user_id}|${input.link_href}`); },
    } as never);
    const item = {
      title: 'Báo cáo tuần',
      customer_id: '42',
      payload_json: { report_id: 'r1', requested_by: 'req', seo_project_ids: ['7'] },
    };
    await service.notifyApprovedReport(item, 'approver');
    expect(created.sort()).toEqual([
      'uid:15|/seo/agent/reports/r1',
      'uid:approver|/seo/agent/reports/r1',
      'uid:req|/seo/agent/reports/r1',
    ]);
    created.length = 0;
    await service.notifyApprovedReport(item, 'req');
    expect(created.sort()).toEqual([
      'uid:15|/seo/agent/reports/r1',
      'uid:req|/seo/agent/reports/r1',
    ]);
  });

  it('logs and returns no owners when the project table is missing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor({
      query: async () => {
        const err = new Error('missing') as Error & { code: string };
        err.code = '42P01';
        throw err;
      },
    });
    await expect(repo.customerOwnerStaffIds('42', ['7'])).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('42P01'));
    warn.mockRestore();
  });
});
