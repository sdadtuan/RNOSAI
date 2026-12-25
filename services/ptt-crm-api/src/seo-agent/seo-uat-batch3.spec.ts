import { OPEN_CRITICAL_SQL, openCriticalCountSql } from '../seo-common/seo-open-critical';
import { parseRankCsv } from '../seo-ranks/seo-rank-csv';
import { pagespeedApiKey, translateCwvError } from '../seo-technical/seo-cwv-errors';
import { alertTitleSearchSql, foldVietnamese, normalizeAlertTitleQuery } from './seo-alert-search';

describe('SEO UAT batch 3 API helpers', () => {
  it('S5-24 uses one open-critical predicate for every counter', () => {
    expect(OPEN_CRITICAL_SQL).toContain("severity = 'critical'");
    expect(OPEN_CRITICAL_SQL).toContain("status NOT IN ('closed', 'verified')");
    expect(openCriticalCountSql('seo_aeo', '$1')).toContain('customer_id = $1');
  });

  it('S5-26 rejects bad rank CSV rows with line numbers', () => {
    const parsed = parseRankCsv('phrase,position,date\nseo agency,5,2026-12-01\n,abc,not-a-date\n');
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.errors.map((row) => row.line)).toEqual([3]);
    expect(parseRankCsv('keyword,rank\n').errors[0].error).toMatch(/header|dữ liệu/i);
  });

  it('S5-20 explains a missing PageSpeed key in Vietnamese', () => {
    expect(translateCwvError('pagespeed_api_key_missing')).toContain('PAGESPEED_API_KEY');
    expect(pagespeedApiKey({ SEO_PAGESPEED_API_KEY: 'abc' })).toBe('abc');
  });

  it('S5-09 normalizes alert title search for case, spaces and Vietnamese', () => {
    expect(normalizeAlertTitleQuery('  Sửa   title ')).toBe('Sửa title');
    expect(foldVietnamese('Cảnh báo')).toBe('canh bao');
    expect(alertTitleSearchSql(4, 5)).toContain('ILIKE $4');
    expect(alertTitleSearchSql(4, 5)).toContain('ILIKE $5');
  });
});
