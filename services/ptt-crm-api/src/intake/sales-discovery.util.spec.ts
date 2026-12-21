import {
  addDiscoveryService,
  buildDiscoveryCompatAnswers,
  preserveFilledDiscoveryFields,
  discoveryClientBriefPatch,
  discoveryConsultFormPatch,
  discoveryProgress,
  attachServicePhaseChildren,
  groupCatalogServices,
  isDiscoveryComplete,
  normalizeSalesDiscoveryBrief,
  parseWebsiteBundle,
  prefillSalesDiscovery,
  primaryServiceSlug,
  sessionHasCompleteDiscovery,
  toggleDiscoveryChannel,
  emptySalesDiscoveryBrief,
} from './sales-discovery.util';

function filledBrief() {
  return normalizeSalesDiscoveryBrief({
    company_name: 'Spa Hoa',
    industry: 'spa',
    flagship_product: 'Massage',
    contact_name: 'An',
    phone: '0901234567',
    services: ['ai-chatbot-ban-hang', 'thiet-lap-crm'],
    biggest_problem: 'Ít lead',
    marketing_goal: '30 lead/tháng',
    target_customers: 'Nữ 25-45',
    region: 'TP.HCM',
    budget_band: '10_30',
    timeline_band: 'this_month',
    call_notes: 'Gọi 10 phút, quan tâm chatbot',
    temperature: 'hot',
    websites: 'https://spa.vn https://facebook.com/spa',
    channels: ['facebook', 'none'],
  });
}

describe('sales-discovery.util', () => {
  it('counts core fields including AI Solution channels and treats services as required', () => {
    const empty = discoveryProgress(emptySalesDiscoveryBrief());
    expect(empty.total).toBe(15);
    expect(empty.filled).toBe(0);
    expect(empty.missing).toContain('Dịch vụ quan tâm');
    expect(empty.missing).toContain('Kênh muốn chạy và cách chốt đơn');
    expect(isDiscoveryComplete(filledBrief())).toBe(true);
    expect(discoveryProgress(filledBrief()).filled).toBe(15);
  });

  it('drops "Chưa triển khai" when another channel is selected', () => {
    const brief = filledBrief();
    expect(brief.channels).toEqual(['facebook']);
    expect(toggleDiscoveryChannel(['facebook'], 'none')).toEqual(['none']);
    expect(toggleDiscoveryChannel(['none'], 'google')).toEqual(['google']);
  });

  it('parses website bundle and consult/client patches', () => {
    const urls = parseWebsiteBundle('https://spa.vn https://facebook.com/spa https://tiktok.com/@spa');
    expect(urls.website).toContain('spa.vn');
    expect(urls.fanpage).toContain('facebook.com');
    expect(urls.tiktok).toContain('tiktok.com');
    const brief = filledBrief();
    const form = discoveryConsultFormPatch(brief);
    expect(form.goal).toBe('30 lead/tháng');
    expect(form.target_audience).toBe('Nữ 25-45');
    expect(form.need).toBe('Ít lead');
    const client = discoveryClientBriefPatch(brief);
    expect(client.goal).toBe('30 lead/tháng');
    expect(client.website).toContain('spa.vn');
    expect(primaryServiceSlug(brief.services)).toBe('ai-chatbot-ban-hang');
  });

  it('prefills from lead + legacy session and keeps an existing brief', () => {
    const prefilled = prefillSalesDiscovery({
      company_name: 'Lead Co',
      full_name: 'Bánh',
      phone: '0911',
      email: 'a@b.c',
      need: 'Need from lead',
      industry_slug: 'fnb',
      session: {
        company_name: 'Session Co',
        contact_name: 'Chi',
        contact_role: 'owner',
        lead_temperature: 'warm',
        service_slug: 'thiet-ke-landing-page',
        answers_json: { notes: 'ghi chú cũ', crm_fields: { need: 'pain' } },
      },
    });
    expect(prefilled.company_name).toBe('Session Co');
    expect(prefilled.contact_name).toBe('Chi');
    expect(prefilled.phone).toBe('0911');
    expect(prefilled.industry).toBe('fnb');
    expect(prefilled.biggest_problem).toBe('pain');
    expect(prefilled.temperature).toBe('warm');
    expect(prefilled.services).toEqual(['thiet-ke-landing-page']);
    expect(prefilled.call_notes).toBe('ghi chú cũ');

    const existing = prefillSalesDiscovery({
      company_name: 'Ignored',
      session: {
        answers_json: { discovery_brief: filledBrief() },
      },
    });
    expect(existing.company_name).toBe('Spa Hoa');
    expect(sessionHasCompleteDiscovery({ discovery_brief: filledBrief() })).toBe(true);
  });

  it('merges compat answers and adds services without duplicates', () => {
    const answers = buildDiscoveryCompatAnswers({ keep: 1, crm_fields: { other: 'x' } }, filledBrief());
    expect(answers.keep).toBe(1);
    expect((answers.crm_fields as { other: string; need: string }).other).toBe('x');
    expect((answers.crm_fields as { need: string }).need).toBe('Ít lead');
    expect(answers.discovery_brief).toMatchObject({ company_name: 'Spa Hoa' });
    expect((answers.discovery_brief as { websites: string }).websites).toContain('spa.vn');
    expect((answers.crm_fields as { fanpage: string }).fanpage).toContain('facebook.com');
    expect(addDiscoveryService(['a'], 'a')).toEqual(['a']);
    expect(addDiscoveryService(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('does not wipe a previously saved websites value with an empty incoming field', () => {
    const kept = preserveFilledDiscoveryFields(filledBrief(), normalizeSalesDiscoveryBrief({
      ...filledBrief(),
      websites: '',
    }));
    expect(kept.websites).toContain('spa.vn');
    const answers = buildDiscoveryCompatAnswers({}, kept);
    expect((answers.discovery_brief as { websites: string }).websites).toContain('facebook.com');
    expect((answers.crm_fields as { fanpage: string }).fanpage).toContain('facebook.com');
  });

  it('groups library brief services by brief category fields', () => {
    const groups = groupCatalogServices([
      { slug: 'BOT', name: 'Chatbot', brief_category_key: 'ai', brief_category_title: 'AI', brief_category_sort: 4 },
      { slug: 'SEO', name: 'SEO', brief_category_key: 'acquire', brief_category_title: 'Acquire', brief_category_sort: 2 },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.key).toBe('acquire');
    expect(groups[1]?.services[0]?.slug).toBe('BOT');
  });
});

describe('attachServiceItemChildren', () => {
  it('adds item children under each brief group', () => {
    const out = attachServicePhaseChildren(
      [{ slug: 'EM', name: 'Email' }],
      [{ service_code: 'EM', item_id: 42, item_code: 'EM-01-01', task_name: 'Setup ESP' }],
    );
    expect(out[0].children).toEqual([{ slug: 'item:42', name: 'Setup ESP', code: 'EM-01-01' }]);
  });
});

describe('attachServiceItemChildren (library)', () => {
  it('replaces prior children when library tasks are supplied', () => {
    const out = attachServicePhaseChildren(
      [{ slug: 'SEO', name: 'SEO', children: [{ slug: 'scope:99', name: 'legacy' }] }],
      [{ service_code: 'SEO', item_id: 7, item_code: 'SEO-02-02', task_name: 'Ky thuat audit' }],
    );
    expect(out[0].children).toEqual([{ slug: 'item:7', name: 'Ky thuat audit', code: 'SEO-02-02' }]);
  });
});
