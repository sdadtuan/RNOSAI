import {
  EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL,
  EXPAND_BRIEF_CODES_TO_SERVICES_SQL,
  LIBRARY_BRIEF_ITEMS_SQL,
  groupLibraryBriefServices,
  normalizeLibraryBriefCode,
} from './library-brief-options';

describe('library-brief-options', () => {
  it('normalizes brief group codes', () => {
    expect(normalizeLibraryBriefCode(' seo ')).toBe('SEO');
  });

  it('does not expand legacy scope brief codes via SQL', () => {
    expect(EXPAND_BRIEF_CODES_TO_SERVICES_SQL).not.toMatch(/crm_service_scope_rows/);
    expect(EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL).not.toMatch(/crm_service_scope_rows/);
    expect(LIBRARY_BRIEF_ITEMS_SQL).not.toMatch(/crm_service_scope_rows/);
    expect(LIBRARY_BRIEF_ITEMS_SQL).toMatch(/crm_service_items/i);
    expect(EXPAND_BRIEF_CODES_TO_SERVICES_SQL).toMatch(/via_item/i);
    expect(EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL).toMatch(/via_item/i);
  });

  it('groups services under brief categories from DB fields', () => {
    const groups = groupLibraryBriefServices([
      { slug: 'BOT', name: 'Chatbot', brief_category_key: 'ai', brief_category_title: 'AI', brief_category_sort: 4 },
      { slug: 'SEO', name: 'SEO', brief_category_key: 'acquire', brief_category_title: 'Acquire', brief_category_sort: 2 },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.key).toBe('acquire');
    expect(groups[1]?.key).toBe('ai');
    expect(groups[0]?.services.map((s) => s.slug)).toEqual(['SEO']);
  });
});