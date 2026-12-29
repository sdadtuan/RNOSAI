import { AppConfigService } from '../config/app-config.service';
import { SeoRanksRepository } from './seo-ranks.repository';

describe('SeoRanksRepository UAT-28', () => {
  function repoWith(query: jest.Mock) {
    const repo = new SeoRanksRepository({} as AppConfigService);
    (repo as unknown as { pool: { query: jest.Mock; end: () => Promise<void> } }).pool = {
      query,
      end: async () => undefined,
    };
    return repo;
  }

  it('writes market and device on rank snapshots', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await repoWith(query).recordSnapshot({
      trackedKeywordId: 7,
      snapshotDate: '2026-12-28',
      position: 4,
      urlFound: 'https://example.test/khach-mau',
      source: 'stub-test',
      market: 'VN',
      device: 'mobile',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(String(query.mock.calls[0][0])).toContain('market, device');
    expect(query.mock.calls[0][1]).toEqual([7, '2026-12-28', 4, 'https://example.test/khach-mau', 'stub-test', 'VN', 'mobile']);
  });

  it('filters listSnapshots by market and device', async () => {
    const query = jest.fn().mockResolvedValue({
      rows: [{ id: 1, phrase: 'khach mau', market: 'VN', device: 'mobile' }],
    });
    const rows = await repoWith(query).listSnapshots(9, { market: 'VN', device: 'mobile' });
    expect(rows).toHaveLength(1);
    const sql = String(query.mock.calls[0][0]);
    expect(sql).toContain("COALESCE(NULLIF(s.market, ''), t.market, 'VN')");
    expect(sql).toContain("COALESCE(NULLIF(s.device, ''), t.device, 'desktop')");
    expect(query.mock.calls[0][1]).toEqual([9, 'VN', 'mobile']);
  });
});
