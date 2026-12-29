import { SeoAgentService } from './seo-agent.service';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const RESTRICTED = { restricted: true, allowedClientIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] };

describe('SEO Agent customer enrichment', () => {
  it('filters the list by customer and keeps ClientScope on a restricted user', async () => {
    const listItems = jest.fn(async (input: { customerId?: string | null; clientIds: string[] | null }) => ({
      total: input.customerId === '11' ? 1 : 0,
      rows: input.customerId === '11'
        ? [{
            id: 'item-1',
            customer_id: '11',
            client_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            site_id: 'site-a',
            site: { id: 'site-a', domain: 'shop.example', project_name: 'Site Alpha' },
            seo_project_id: '3',
          }]
        : [],
    }));
    const itemCounts = jest.fn(async () => ({ tabs: { pending: 1 } }));
    const repo = {
      itemCounts: jest.fn(async () => ({})),
      customersByIds: jest.fn(async (ids: string[]) => ids.map((id) => ({ id, name: id === '11' ? 'Khach Alpha' : 'Khach Beta', code: null }))),
      projectsByIds: jest.fn(async () => [{ id: '3', customer_id: '11', name: 'Du an Alpha' }]),
      sitesByIds: jest.fn(async () => [{ id: 'site-a', customer_id: '11' }]),
    };
    const service = new SeoAgentService(
      repo as never,
      undefined,
      { expireTogether: async () => undefined, listItems, itemCounts } as never,
    );

    const listed = await service.listItems(RESTRICTED, { customer_id: '11', tab: 'pending' });
    expect(listItems).toHaveBeenCalledWith(expect.objectContaining({
      customerId: '11',
      clientIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    }));
    expect(listed?.rows[0]).toMatchObject({
      customer_label: 'Khach Alpha (#11)',
      customer_project_name: 'Site Alpha',
      customer_link_status: 'ok',
    });

    await service.itemCounts(RESTRICTED, { customer_id: '11' });
    expect(itemCounts).toHaveBeenCalledWith(
      ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      expect.objectContaining({ customerId: '11' }),
    );

    const hidden = await service.listItems(OPEN, { customer_id: '99' });
    expect(hidden?.rows).toEqual([]);
  });
});
