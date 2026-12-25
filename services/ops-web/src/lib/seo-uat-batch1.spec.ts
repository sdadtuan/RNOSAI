import { describe, expect, it } from 'vitest';
import { seoAgentListFilters } from './seo-uat-batch1';
import { mergeGeoPrompts, unknownIndustryPromptNotice } from './seo-uat-batch1';
import { countValidTrackedKeywords } from './seo-uat-batch1';

describe('SEO UAT batch 1 ops-web', () => {
  it('S5-08 sends seo_project_id for a numeric PTT Store project', () => {
    expect(seoAgentListFilters({ customerId: '42', projectId: '17' })).toEqual({
      customer_id: '42',
      seo_project_id: '17',
    });
    expect(seoAgentListFilters({ customerId: '42', projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).toEqual({
      customer_id: '42',
      project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
  });

  it('S5-03 keeps current prompts when the industry has no catalog and does not duplicate on reload', () => {
    const current = [{ promptText: 'Prompt đang có', industry: 'spa', intent: 'kham-pha', priority: 1 }];
    expect(mergeGeoPrompts(current, [])).toEqual(current);
    expect(unknownIndustryPromptNotice('ngành lạ', 0)).toContain('ngành lạ');
    const loaded = [
      { promptText: 'Prompt đang có', industry: 'thiet-ke-website', intent: 'kham-pha', priority: 1 },
      { promptText: 'Chi phí thiết kế website', industry: 'thiet-ke-website', intent: 'gia', priority: 1 },
    ];
    expect(mergeGeoPrompts(current, loaded).map((row) => row.promptText)).toEqual([
      'Prompt đang có',
      'Chi phí thiết kế website',
    ]);
  });

  it('S5-05 counts only tracked keyword rows that have text', () => {
    expect(countValidTrackedKeywords([{ keyword: 'seo' }, { keyword: '  ' }, { keyword: '' }])).toBe(1);
  });
});
