import {
  cwvRating,
  describeSeoCron,
  escapeLikePattern,
  fillGscCalendarDays,
  generateTopicBrief,
  httpIssueForStatus,
  issueSuggestion,
  likeContains,
  nextCronRunIct,
  normalizeRankPhrase,
  sameAsProfileError,
  schemaNotReadyMessage,
} from './seo-uat-consolidated';

describe('SEO UAT consolidated helpers', () => {
  it('S5-07 describes WF02 daily 06:00 ICT and manual workflows', () => {
    expect(describeSeoCron('0 6 * * *')).toBe('Hằng ngày 06:00 ICT');
    expect(describeSeoCron(null)).toBe('Thủ công');
    expect(nextCronRunIct('0 6 * * *', new Date('2026-12-28T00:00:00.000Z'))).toMatch(/ICT$/);
  });

  it('S5-09 escapes LIKE wildcards instead of stripping underscore', () => {
    expect(escapeLikePattern('serp_scrape_denied')).toBe('serp\\_scrape\\_denied');
    expect(likeContains('100%')).toBe('%100\\%%');
  });

  it('UAT-11 treats status 0 as no response, not 5xx', () => {
    expect(httpIssueForStatus(0)?.code).toBe('HTTP_NO_RESPONSE');
    expect(httpIssueForStatus(503)?.code).toBe('HTTP_5XX');
    expect(httpIssueForStatus(200)).toBeNull();
  });

  it('S5-19 does not pass CWV when INP is missing', () => {
    expect(cwvRating(1800, 0.04, null)).toBe('incomplete');
    expect(cwvRating(1800, 0.04, 120)).toBe('pass');
    expect(cwvRating(3200, 0.04, null)).toBe('fail');
  });

  it('UAT-05 fills a suggestion for every issue code', () => {
    expect(issueSuggestion('NEAR_DUPLICATE')).toMatch(/gần trùng/);
    expect(issueSuggestion('TITLE_MISSING', 'Viết title')).toBe('Viết title');
  });

  it('UAT-14 keeps missing GSC days instead of filling zero', () => {
    const filled = fillGscCalendarDays(
      [{ stat_date: '2026-12-27', clicks: 4, impressions: 23 }],
      3,
      new Date('2026-12-28T00:00:00.000Z'),
    );
    expect(filled).toHaveLength(3);
    expect(filled.filter((row) => row.missing)).toHaveLength(2);
    expect(filled.find((row) => row.stat_date === '2026-12-27')?.clicks).toBe(4);
  });

  it('UAT-14 uses the ICT calendar day before 07:00 sáng', () => {
    const filled = fillGscCalendarDays([], 2, new Date('2026-12-27T18:30:00.000Z'));
    expect(filled.map((row) => row.stat_date)).toEqual(['2026-12-27', '2026-12-28']);
  });

  it('S5-27b writes different outlines for two keywords', () => {
    const left = generateTopicBrief({ keyword: 'thiet ke website', intent: 'commercial', industry: 'web' });
    const right = generateTopicBrief({ keyword: 'cham soc da', intent: 'informational', industry: 'spa' });
    expect(left.outline).not.toEqual(right.outline);
    expect(String(left.outline)).toContain('thiet ke website');
    expect(String(right.outline)).toContain('cham soc da');
  });

  it('UAT-27 normalizes trailing punctuation without merging devices', () => {
    expect(normalizeRankPhrase('  thiết kế website.  ')).toBe('thiết kế website');
    expect(normalizeRankPhrase('seo agency')).toBe('seo agency');
  });

  it('S5-01 rejects generic social homepages and accepts a profile URL', () => {
    expect(sameAsProfileError('https://facebook.com/')).toMatch(/hồ sơ|trang chủ/);
    expect(sameAsProfileError('https://example.test/khach-mau')).toBeNull();
  });

  it('S5-20 explains missing CWV schema in Vietnamese', () => {
    expect(schemaNotReadyMessage('cwv')).toMatch(/seo_cwv_snapshots/);
    expect(schemaNotReadyMessage('pagespeed')).toMatch(/PageSpeed/);
    expect(schemaNotReadyMessage('url')).toMatch(/URL/);
  });
});
