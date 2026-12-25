import { BadRequestException } from '@nestjs/common';
import { SeoAgentService } from './seo-agent.service';
import { GEO_PROMPT_CATALOG } from './data/geo-prompts.catalog';
import { mapSeoItemQuery } from './seo-item-query';
import { normalizeGeoIndustry } from './geo-industry';
import { trackedKeywordsToSync } from './seo-tracked-sync';

const SCOPE = { restricted: false, allowedClientIds: [] as string[] };

describe('SEO UAT batch 1', () => {
  it('S5-08 maps a numeric project_id to seo_project_id and still rejects garbage', () => {
    expect(mapSeoItemQuery({ project_id: '17' })).toEqual({ project_id: undefined, seo_project_id: '17' });
    expect(mapSeoItemQuery({ seo_project_id: '17' })).toEqual({ project_id: undefined, seo_project_id: '17' });
    expect(mapSeoItemQuery({ project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).toEqual({
      project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      seo_project_id: undefined,
    });
    expect(() => mapSeoItemQuery({ project_id: 'ptt-store' })).toThrow(BadRequestException);
    expect(() => mapSeoItemQuery({ seo_project_id: '0' })).toThrow(BadRequestException);
  });

  it('S5-08 listItems accepts the PTT Store numeric project id', async () => {
    const listItems = jest.fn(async () => ({ rows: [], total: 0 }));
    const service = new SeoAgentService(
      { expireDue: async () => undefined, itemCounts: async () => ({}) } as never,
      undefined,
      { listItems, expireTogether: async () => undefined, itemCounts: async () => ({}) } as never,
    );
    await expect(service.listItems(SCOPE, { project_id: '17' })).resolves.toMatchObject({ rows: [] });
    expect(listItems).toHaveBeenCalledWith(expect.objectContaining({ seoProjectId: '17', projectId: null }));
  });

  it('S5-03 loads the website-design catalog for accented and plain industry names', () => {
    const service = new SeoAgentService({} as never);
    const accented = service.promptCatalog('Thiết kế Website');
    const plain = service.promptCatalog('thiet ke web');
    const spoken = service.promptCatalog('làm website');
    expect(accented.length).toBeGreaterThan(0);
    expect(accented.every((row) => row.industry === 'thiet-ke-website')).toBe(true);
    expect(plain.map((row) => row.promptText)).toEqual(accented.map((row) => row.promptText));
    expect(spoken.map((row) => row.promptText)).toEqual(accented.map((row) => row.promptText));
    expect(GEO_PROMPT_CATALOG.some((row) => row.industry === 'thiet-ke-website')).toBe(true);
    expect(normalizeGeoIndustry('  SPA ')).toBe('spa');
    expect(service.promptCatalog('ngành chưa có mẫu')).toEqual([]);
  });

  it('S5-06 reuses a live workflow for the same site, template and client', async () => {
    const insertDraftWorkflow = jest.fn(async () => 'new-id');
    const findLiveSeoWorkflow = jest.fn(async () => 'kept-id');
    const service = new SeoAgentService({
      resolveExistingClient: async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      getSite: async () => ({ max_urls: 500 }),
      findLiveSeoWorkflow,
      insertDraftWorkflow,
    } as never);
    const again = await service.instantiate(
      'WF02',
      {
        customerId: '42',
        projectId: null,
        clientId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        siteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
      SCOPE,
      'ceo@example.test',
    );
    expect(again).toEqual({ id: 'kept-id', status: 'draft', activates: false });
    expect(findLiveSeoWorkflow).toHaveBeenCalledWith({
      siteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      templateCode: 'WF02',
      clientId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(insertDraftWorkflow).not.toHaveBeenCalled();
  });

  it('S5-05 sync drops tracked keywords removed from the form', () => {
    expect(trackedKeywordsToSync([
      { keyword: ' thiết kế website ', targetUrl: null, locationCode: 2704, languageCode: 'vi', device: 'desktop', depth: 30, priority: 2, active: true },
      { keyword: '   ', targetUrl: null, locationCode: 2704, languageCode: 'vi', device: 'desktop', depth: 30, priority: 2, active: true },
    ])).toEqual([
      { keyword: 'thiết kế website', targetUrl: null, locationCode: 2704, languageCode: 'vi', device: 'desktop', depth: 30, priority: 2, active: true },
    ]);
  });
});
