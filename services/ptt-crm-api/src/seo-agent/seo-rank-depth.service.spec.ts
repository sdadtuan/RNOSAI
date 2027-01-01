import { ForbiddenException } from '@nestjs/common';
import { SeoRankDepthService } from './seo-rank-depth.service';

describe('GĐ2-F rank depth customer scope', () => {
  const previous = process.env.SEO_RANK_DEPTH_100_ENABLED;

  beforeEach(() => {
    process.env.SEO_RANK_DEPTH_100_ENABLED = '1';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_RANK_DEPTH_100_ENABLED;
    else process.env.SEO_RANK_DEPTH_100_ENABLED = previous;
  });

  it('refuses a customer outside the staff client scope', async () => {
    const service = new SeoRankDepthService(
      {} as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [{ clientId: 'client-b' }] }) } as never,
    );
    await expect(
      service.readForCustomer('5', '2026-12', { restricted: true, allowedClientIds: ['client-a'] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
