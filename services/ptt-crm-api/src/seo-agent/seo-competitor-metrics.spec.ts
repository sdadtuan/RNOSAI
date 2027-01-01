import { domainInTop10, keywordGaps, parseTrafficEtv, TRAFFIC_LABEL } from './seo-competitor-metrics';

describe('GĐ2-C keyword gap and traffic', () => {
  const top10 = [
    'https://rival.test/a',
    'https://other.test/b',
    'https://client.test/c',
  ];

  it('finds an approved competitor in top 10 and ignores an unapproved domain', () => {
    expect(domainInTop10(top10, 'rival.test')).toBe(1);
    const gaps = keywordGaps({
      keyword: 'máy lọc nước',
      clientDomain: 'client.test',
      clientRank: 3,
      top10: ['https://rival.test/a', 'https://pending.test/b'],
      approvedDomains: ['rival.test'],
      checkDate: '2026-12-08',
    });
    expect(gaps).toEqual([
      { keyword: 'máy lọc nước', clientRank: 3, competitorDomain: 'rival.test', competitorPosition: 1, checkDate: '2026-12-08' },
    ]);
  });

  it('does not create a gap when the client is already in the top 10', () => {
    expect(keywordGaps({
      keyword: 'k',
      clientDomain: 'client.test',
      clientRank: 3,
      top10,
      approvedDomains: ['rival.test'],
      checkDate: '2026-12-08',
    })).toEqual([]);
  });

  it('reads Labs organic.etv and keeps a missing value null', () => {
    expect(parseTrafficEtv(JSON.stringify({
      tasks: [{ cost: 0.01, result: [{ metrics: { organic: { etv: 120.5 } } }] }],
    })).etv).toBe(120.5);
    expect(parseTrafficEtv(JSON.stringify({ tasks: [{ result: [{}] }] })).etv).toBeNull();
    expect(TRAFFIC_LABEL).toBe('Lưu lượng ước tính (DataForSEO Labs)');
    expect(TRAFFIC_LABEL).not.toMatch(/GA4|phiên/);
  });
});
