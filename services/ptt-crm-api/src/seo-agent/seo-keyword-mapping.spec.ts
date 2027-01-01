import { previousPeriod, suggestTargetUrl } from './seo-keyword-mapping';

describe('GĐ2-D mapping suggestion order', () => {
  it('prefers rank target, then GSC page, then cluster target', () => {
    expect(suggestTargetUrl({ rankTarget: 'https://a.test/r', gscPage: 'https://a.test/g', clusterTarget: 'https://a.test/c' }))
      .toEqual({ url: 'https://a.test/r', source: 'rank_target' });
    expect(suggestTargetUrl({ rankTarget: null, gscPage: 'https://a.test/g', clusterTarget: 'https://a.test/c' }))
      .toEqual({ url: 'https://a.test/g', source: 'gsc_query_page' });
    expect(suggestTargetUrl({ rankTarget: null, gscPage: null, clusterTarget: 'https://a.test/c' }))
      .toEqual({ url: 'https://a.test/c', source: 'cluster_target' });
    expect(suggestTargetUrl({ rankTarget: null, gscPage: null, clusterTarget: null }).source).toBe('manual');
  });

  it('copies from the previous calendar month', () => {
    expect(previousPeriod('2026-01')).toBe('2025-12');
    expect(previousPeriod('2026-12')).toBe('2026-11');
  });
});
