import {
  diffInheritedSeed,
  entryCountsTowardSpend,
  needsCapConfirm,
  needsOverspendConfirm,
  resolveModules,
  summarizeExecutionMoney,
} from './marketing-execution.seed';

function sections(partial: Record<string, unknown>) {
  const wrap = (content: unknown) => ({ content });
  return {
    content: wrap(partial.content ?? {}),
    media: wrap(partial.media ?? {}),
    crm_conversion: wrap(partial.crm ?? {}),
    kpi: wrap(partial.kpi ?? {}),
    work_plan: wrap(partial.work_plan ?? {}),
    brief: wrap(partial.brief ?? {}),
  };
}

describe('marketing-execution seed', () => {
  it('does not create an ads row from a channel with empty budget and no setup', () => {
    const diff = diffInheritedSeed({
      sections: sections({
        media: { monthly_budget_rows: [{ channel: '123123123', t1: '', t2: '', total: '' }], channel_setup: [] },
      }),
      existingItems: [],
      existingKpis: [],
    });
    expect(diff.items.filter((i) => i.kind === 'ads')).toEqual([]);
  });

  it('inserts content, ads, crm and kpi when missing, and a reopen adds nothing', () => {
    const src = sections({
      content: { topics: [{ id: 't1', name: 'Hook Tết', channel: 'Facebook', format: 'Reel', pillar: 'Brand', hook: 'Mở' }] },
      media: {
        monthly_budget_rows: [
          { channel: 'Facebook', t1: '20', total: '20' },
          { channel: 'TikTok', total: '15' },
        ],
        channel_setup: [{ channel: 'Facebook', objective: 'Lead', format: 'Video' }],
      },
      crm: { funnel: { valid_leads: '300', bookings: 120, used: '80' } },
      kpi: { kpis: [{ name: 'Lead', target: '300', unit: 'lead', frequency: 'Tháng', group: 'Hiệu quả' }] },
    });
    const first = diffInheritedSeed({ sections: src, existingItems: [], existingKpis: [] });
    expect(first.items.map((i) => i.kind).sort()).toEqual(['ads', 'ads', 'content', 'crm', 'crm', 'crm']);
    const fb = first.items.find((i) => i.kind === 'ads' && i.channel === 'Facebook');
    expect(fb?.data.budget_vnd).toBe(20_000_000);
    expect(fb?.data.spend_vnd).toBe(0);
    expect(fb?.data.source).toBe('mp05');
    expect(first.items.find((i) => i.kind === 'ads' && i.channel === 'TikTok')?.data.budget_vnd).toBe(15_000_000);
    expect(first.items.find((i) => i.kind === 'content')?.data.topic_id).toBe('t1');
    expect(first.kpis).toEqual([
      expect.objectContaining({ source: 'mp', name: 'Lead', target_num: 300, locked: true }),
    ]);

    const again = diffInheritedSeed({
      sections: src,
      existingItems: first.items.map((i) => ({ kind: i.kind, channel: i.channel, title: i.title, data: i.data })),
      existingKpis: first.kpis.map((k) => ({ source: k.source, name: k.name })),
    });
    expect(again.items).toEqual([]);
    expect(again.kpis).toEqual([]);
  });

  it('keeps an existing campaign spend and budget by not emitting an update', () => {
    const diff = diffInheritedSeed({
      sections: sections({
        media: { monthly_budget_rows: [{ channel: '123123123' }] },
        content: { topics: [{ id: 'x', name: '123123', channel: '12312' }] },
        crm: { funnel: { valid_leads: 1, bookings: 1, visits: 1, used: 1 } },
        kpi: { kpis: [{ name: '1', target: '123' }] },
      }),
      existingItems: [
        { kind: 'ads', code: 'ADS-001', channel: '123123123', title: '123123123', data: { source: 'mp05', budget_vnd: 123120, spend_vnd: 31223123 } },
        { kind: 'content', code: 'CNT-001', channel: '12312', title: '123123', data: { source: 'mp04', topic_id: 'x' } },
        { kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ', data: { source: 'mp06', funnel_key: 'valid_leads', target: 1 } },
        { kind: 'crm', code: 'CRM-002', title: 'Lịch hẹn / tư vấn', data: { funnel_key: 'bookings' } },
        { kind: 'crm', code: 'CRM-003', title: 'Gặp / tham quan', data: { funnel_key: 'visits' } },
        { kind: 'crm', code: 'CRM-004', title: 'Chuyển đổi (mua / sử dụng)', data: { funnel_key: 'used' } },
      ],
      existingKpis: [{ source: 'mp', name: '1' }],
    });
    expect(diff.items).toEqual([]);
    expect(diff.kpis).toEqual([]);
  });

  it('does not seed media from an ads channel, and does seed a real video production row', () => {
    const empty = diffInheritedSeed({
      sections: sections({
        media: { monthly_budget_rows: [{ channel: 'Facebook', total: '20' }] },
        content: { production_rows: [{ name: 'Bài blog', shoot: '' }, { name: '123123' }] },
      }),
      existingItems: [],
      existingKpis: [],
    });
    expect(empty.items.filter((i) => i.kind === 'media')).toEqual([]);
    expect(empty.items.filter((i) => i.kind === 'ads')).toHaveLength(1);

    const video = diffInheritedSeed({
      sections: sections({
        content: { production_rows: [{ id: 'p1', name: 'Video TVC khai trương', shoot: '2026-12-01', ratio: '9:16' }] },
        work_plan: { items: [{ title: 'Quay TVC showroom', item_code: 'VID-001', group_code: 'VID' }] },
      }),
      existingItems: [],
      existingKpis: [],
      services: [{ item_code: 'VID-001', group_code: 'VID', title: 'Quay TVC showroom', included: true }],
    });
    const media = video.items.filter((i) => i.kind === 'media');
    expect(media.map((i) => i.title).sort()).toEqual(['Quay TVC showroom', 'Video TVC khai trương']);
  });

  it('fills estimated KPI only when MP 09 is empty and does not overwrite a named KPI', () => {
    const filled = diffInheritedSeed({
      sections: sections({ kpi: { kpis: [{ name: 'Lead', target: '10' }] } }),
      existingItems: [],
      existingKpis: [],
      campaignKpis: [{ name: 'Reach', target: '1000' }],
    });
    expect(filled.kpis.map((k) => k.source)).toEqual(['mp']);

    const estimate = diffInheritedSeed({
      sections: sections({ kpi: { kpis: [] } }),
      existingItems: [],
      existingKpis: [{ source: 'extra', name: 'Reach' }],
      campaignKpis: [
        { name: 'Reach', target: '1000' },
        { name: 'Click', target: '50', unit: '' },
      ],
    });
    expect(estimate.kpis.map((k) => k.name)).toEqual(['Click']);
    expect(estimate.kpis[0].source).toBe('estimate');
  });

  it('hides media when the plan only has ad channels, and keeps ads when a campaign already exists', () => {
    const lead108 = resolveModules({
      sections: sections({
        content: { topics: [{ name: '123123', channel: '12312' }] },
        media: { monthly_budget_rows: [{ channel: '123123123' }] },
        crm: { funnel: { valid_leads: 1, bookings: 1, visits: 1, used: 1 } },
        work_plan: { items: [{ title: 'Logo', group_code: 'BI', item_code: 'BI-001' }] },
      }),
      items: [{ kind: 'content' }, { kind: 'ads' }, { kind: 'crm' }],
      serviceSlug: 'dich-vu-seo-tong-the',
    });
    expect(lead108).toEqual({ content: true, media: false, calendar: true, ads: true, crm: true });

    const lead133 = resolveModules({
      sections: sections({
        content: { topics: [{ name: 'Bài 1' }] },
        media: {
          monthly_budget_rows: [
            { channel: 'Facebook', total: '20' },
            { channel: 'TikTok', total: '15' },
          ],
        },
        crm: { funnel: { valid_leads: 300, bookings: 120, used: 80 } },
      }),
      items: [{ kind: 'content' }, { kind: 'ads' }, { kind: 'ads' }, { kind: 'crm' }],
    });
    expect(lead133.media).toBe(false);
    expect(lead133.content && lead133.ads && lead133.crm && lead133.calendar).toBe(true);
  });
});

describe('execution money', () => {
  it('uses campaign spend as the ads actual and does not double-count an ads ledger', () => {
    expect(entryCountsTowardSpend('ads')).toBe(false);
    expect(entryCountsTowardSpend('production')).toBe(true);
    const money = summarizeExecutionMoney({
      mpRows: [{ channel: '123123123', total: '' }],
      ads: [{ channel: '123123123', budget_vnd: 123120, spend_vnd: 31223123 }],
      nonAdsSpentVnd: 1_000_000,
      productionPlannedVnd: 0,
      capVnd: 50_000_000,
    });
    expect(money.ads_spent_vnd).toBe(31223123);
    expect(money.ads_planned_vnd).toBe(123120);
    expect(money.production_spent_vnd).toBe(1_000_000);
    expect(money.total_spent_vnd).toBe(32223123);
    expect(money.over_plan).toBe(true);
    expect(money.by_channel[0].spent_vnd).toBe(31223123);
  });

  it('converts MP 05 millions and warns when actual exceeds plan or cap', () => {
    const money = summarizeExecutionMoney({
      mpRows: [
        { channel: 'Facebook', t1: '20' },
        { channel: 'TikTok', total: '15' },
      ],
      ads: [
        { channel: 'Facebook', budget_vnd: 20_000_000, spend_vnd: 0 },
        { channel: 'TikTok', budget_vnd: 15_000_000, spend_vnd: 0 },
      ],
      nonAdsSpentVnd: 0,
      productionPlannedVnd: 0,
      capVnd: 30_000_000,
    });
    expect(money.ads_planned_vnd).toBe(35_000_000);
    expect(money.ads_spent_vnd).toBe(0);
    expect(money.over_cap).toBe(true);
    expect(money.over_plan).toBe(false);
    expect(needsOverspendConfirm({ nextSpend: 21_000_000, planned: 20_000_000, previousSpend: 0 })).toBe(true);
    expect(needsOverspendConfirm({ nextSpend: 21_000_000, planned: 20_000_000, previousSpend: 21_000_000 })).toBe(false);
    expect(needsOverspendConfirm({ nextSpend: 21_000_000, planned: 20_000_000, confirmed: true })).toBe(false);
    expect(needsCapConfirm({ nextTotalSpent: 31_000_000, planned: 35_000_000, cap: 30_000_000 })).toBe(true);
    expect(needsCapConfirm({ nextTotalSpent: 10_000_000, planned: 35_000_000, cap: 30_000_000 })).toBe(false);
  });
});
