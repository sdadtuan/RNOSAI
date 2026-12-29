import { describe, expect, it } from 'vitest';
import { seoIssueLabel, seoIssueSuggestion } from './seo-issue-labels';

const COMMON_CODES = [
  'HTTP_5XX',
  'HTTP_NO_RESPONSE',
  'HTTP_4XX',
  'NEAR_DUPLICATE',
  'ROBOTS_DISALLOW_ALL',
  'MISSING_TITLE',
  'DUPLICATE_TITLE',
  'MISSING_META_DESC',
  'MISSING_H1',
  'THIN_CONTENT',
  'REDIRECT_CHAIN',
  'MISSING_CANONICAL',
  'TITLE_MISSING',
  'TITLE_DUPLICATE',
  'META_DESC_MISSING',
  'H1_COUNT',
  'CANONICAL_MISSING',
  'REDIRECT_IN_SITEMAP',
  'NOINDEX_IN_SITEMAP',
  'ROBOTS_NO_SITEMAP',
  'CANONICAL_OTHER',
  'TITLE_LENGTH',
  'META_DESC_DUPLICATE',
  'DUPLICATE_CONTENT',
  'NO_STRUCTURED_DATA',
  'JSON_LD_INVALID',
  'IMG_NO_ALT',
  'ORPHAN_PAGE',
  'HOME_NOINDEX',
  'HOME_NOSNIPPET',
  'NO_ORG_SCHEMA',
  'NO_WEBSITE_SCHEMA',
  'NO_SAMEAS',
  'NO_FAQ',
  'NO_ABOUT_LINK',
  'NO_CONTACT',
  'NO_LLMS_TXT',
  'LLM_HTTP',
  'LLM_INVALID_JSON',
  'AI_BOT_BLOCKED_GOOGLEBOT',
  'AI_POLICY_GPTBOT',
];

describe('seo-issue-labels', () => {
  it('maps common audit codes to Vietnamese labels and suggestions', () => {
    expect(seoIssueLabel('HTTP_5XX').labelVi).toMatch(/Lỗi máy chủ \(5xx\)/);
    expect(seoIssueLabel('HTTP_NO_RESPONSE').labelVi).toMatch(/Không phản hồi/);
    expect(seoIssueLabel('NEAR_DUPLICATE').labelVi).toMatch(/gần trùng/);
    for (const code of COMMON_CODES) {
      const row = seoIssueLabel(code);
      expect(row.labelVi.length).toBeGreaterThan(8);
      expect(row.defaultSuggestionVi.length).toBeGreaterThan(8);
      expect(row.labelVi).not.toBe(code);
    }
  });

  it('falls back to a clear Vietnamese message for unknown codes', () => {
    const row = seoIssueLabel('UNKNOWN_NEW_CODE');
    expect(row.labelVi).toMatch(/UNKNOWN_NEW_CODE/);
    expect(row.labelVi).toMatch(/chưa có diễn giải/);
    expect(row.defaultSuggestionVi).toMatch(/crawl lại|kiểm tra/i);
  });

  it('keeps an existing suggestion and fills a default when empty', () => {
    expect(seoIssueSuggestion('HTTP_5XX', 'Xem log máy chủ')).toBe('Xem log máy chủ');
    expect(seoIssueSuggestion('HTTP_5XX', '')).toBe(seoIssueLabel('HTTP_5XX').defaultSuggestionVi);
    expect(seoIssueSuggestion('HTTP_5XX', null)).toMatch(/máy chủ|log/i);
  });
});
