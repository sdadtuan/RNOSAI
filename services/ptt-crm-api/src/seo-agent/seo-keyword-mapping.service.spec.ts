import { BadRequestException } from '@nestjs/common';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };

describe('GĐ2 mapping approval', () => {
  const previous = process.env.SEO_KEYWORD_MAPPING_ENABLED;

  beforeEach(() => {
    process.env.SEO_KEYWORD_MAPPING_ENABLED = '1';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_KEYWORD_MAPPING_ENABLED;
    else process.env.SEO_KEYWORD_MAPPING_ENABLED = previous;
  });

  it('refuses approval until the row is confirmed', async () => {
    const service = new SeoKeywordMappingService(
      { get: async () => ({ customer_id: '5', period: '2026-12', status: 'suggested' }), decide: async () => undefined } as never,
      { customerSites: async () => ({ name: 'C', sites: [{ clientId: null }] }) } as never,
    );
    await expect(service.decide('id', 'approved', OPEN, 'ceo@ptt.test', 'ceo')).rejects.toBeInstanceOf(BadRequestException);
  });
});
