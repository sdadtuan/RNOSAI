import { diffInheritedSeed, entryCountsTowardSpend, summarizeExecutionMoney } from './marketing-execution.seed';
import {
  classifyKpiMetric,
  clientAdsActuals,
  formatSyncStamp,
  matchAdsCampaigns,
  overlayAdsRows,
  overlayFunnelRow,
  overlayKpi,
  performanceTotals,
  resolveTaskHours,
  rollupEffectiveAdsSpend,
  spendPatchDecision,
  usableChildLeads,
  type PerfCampaign,
} from './marketing-execution.actuals';

const SYNC = '2026-11-13T13:48:00.000Z';

function camp(partial: Partial<PerfCampaign> & Pick<PerfCampaign, 'external_campaign_id' | 'channel'>): PerfCampaign {
  return {
    external_campaign_name: '',
    hub_name: '',
    map_name: '',
    utm_campaign: '',
    spend: 0,
    leads_crm: 0,
    leads_platform: 0,
    conversions: 0,
    synced_at: SYNC,
    ...partial,
  };
}

describe('marketing-execution actuals', () => {
  it('formats the sync stamp in Asia/Saigon', () => {
    expect(formatSyncStamp(SYNC)).toBe('13/11/2026 20:48');
  });

  it('overlays spend and leads when the campaign name matches', () => {
    const campaigns = [
      camp({
        channel: 'meta',
        external_campaign_id: 'ext-1',
        hub_name: 'Tết 2026',
        spend: 1500000,
        leads_crm: 12,
        leads_platform: 40,
        conversions: 3,
      }),
    ];
    const rows = overlayAdsRows(
      [{ id: 1, title: 'Tết 2026', channel: 'Facebook', typedSpend: 9, typedLeads: 1 }],
      campaigns,
    );
    const hit = rows.get('1')!;
    expect(hit.spend.fallback).toBe(false);
    expect(hit.spend.value).toBe(1500000);
    expect(hit.spend.source_kind).toBe('ads_performance');
    expect(hit.spend.synced_at).toBe(SYNC);
    expect(hit.spend.source_label).toContain('Meta');
    expect(hit.spend.source_label).toContain('13/11/2026 20:48');
    expect(hit.leads.value).toBe(12);
    expect(hit.leads.fallback).toBe(false);
    expect(hit.conversions.value).toBe(3);
  });

  it('does not borrow another client when this client has no performance', () => {
    const otherClientSpend = 354_600_000;
    const rows = overlayAdsRows(
      [{ id: 'ADS-001', title: '123123123', channel: '123123123', typedSpend: 31223123, typedLeads: null }],
      [],
    );
    const hit = rows.get('ADS-001')!;
    expect(hit.spend.fallback).toBe(true);
    expect(hit.spend.value).toBe(31223123);
    expect(hit.leads.value).toBeNull();
    expect(hit.spend.value).not.toBe(otherClientSpend);
    expect(clientAdsActuals([])).toBeNull();
    const foreign = [camp({ channel: 'meta', external_campaign_id: 'demo', hub_name: 'Portal', spend: otherClientSpend, leads_platform: 700 })];
    expect(clientAdsActuals(foreign)!.spend.value).toBe(otherClientSpend);
    expect(overlayAdsRows([{ id: 1, title: '123123123', channel: 'Facebook', typedSpend: 31223123 }], []).get('1')!.spend.value).toBe(31223123);
  });

  it('does not assign a client total when two campaigns share a channel and the name misses', () => {
    const campaigns = [
      camp({ channel: 'meta', external_campaign_id: 'a', hub_name: 'Alpha', spend: 100, leads_platform: 4 }),
      camp({ channel: 'meta', external_campaign_id: 'b', hub_name: 'Beta', spend: 250, leads_platform: 6 }),
    ];
    const rows = overlayAdsRows(
      [
        { id: 1, title: 'Chiến dịch mới', channel: 'Facebook', typedSpend: 7, typedLeads: null },
        { id: 2, title: 'Khác', channel: 'Facebook', typedSpend: null, typedLeads: null },
      ],
      campaigns,
    );
    expect(rows.get('1')!.spend.fallback).toBe(true);
    expect(rows.get('1')!.spend.value).toBe(7);
    expect(rows.get('2')!.spend.fallback).toBe(true);
    expect(rows.get('2')!.spend.value).toBeNull();
    expect(rows.get('1')!.spend.value).not.toBe(350);
    expect(matchAdsCampaigns([{ id: 1, title: 'Alpha', channel: 'Facebook' }], campaigns).get('1')?.external_campaign_id).toBe('a');
  });

  it('rolls mixed synced and typed spend and ignores ads ledger rows', () => {
    const mixed = rollupEffectiveAdsSpend(
      [
        { syncedSpend: 1000, typedSpend: 5 },
        { syncedSpend: null, typedSpend: 200 },
      ],
      [
        { category: 'ads', amount: 9999 },
        { category: 'production', amount: 50 },
      ],
    );
    expect(mixed.adsSpent).toBe(1200);
    expect(mixed.ledgerAdsIgnored).toBe(9999);
    expect(entryCountsTowardSpend('ads')).toBe(false);
    const money = summarizeExecutionMoney({
      mpRows: [],
      ads: [{ channel: 'Facebook', spend_vnd: mixed.adsSpent }],
      nonAdsSpentVnd: mixed.otherLedger,
      productionPlannedVnd: 0,
      capVnd: null,
    });
    expect(money.ads_spent_vnd).toBe(1200);
    expect(money.total_spent_vnd).toBe(1250);
    expect(money.ads_spent_vnd).not.toBe(1200 + 9999);
  });

  it('uses synced spend for overspend state and rejects a patch on a synced row', () => {
    const synced = spendPatchDecision({ synced: true, nextSpend: 500, planned: 100, previousSpend: 10, confirmed: true });
    expect(synced.error).toMatch(/không sửa/);
    expect(synced.needsConfirm).toBe(false);
    const fallback = spendPatchDecision({ synced: false, nextSpend: 500, planned: 100, previousSpend: 10, confirmed: false });
    expect(fallback.error).toBeNull();
    expect(fallback.needsConfirm).toBe(true);
    const confirmed = spendPatchDecision({ synced: false, nextSpend: 500, planned: 100, previousSpend: 10, confirmed: true });
    expect(confirmed.needsConfirm).toBe(false);
    expect(performanceTotals([camp({ channel: 'meta', external_campaign_id: 'a', spend: 500 })]).spend).toBe(500);
  });

  it('lets work logs replace the hours column, and falls back when there are none', () => {
    const fromLogs = resolveTaskHours({ actualHours: 2, logHours: 7.4, logCount: 2, latestLogAt: SYNC });
    expect(fromLogs.fallback).toBe(false);
    expect(fromLogs.value).toBe(7.4);
    expect(fromLogs.source_kind).toBe('task_log');
    expect(fromLogs.source_label).toContain('nhật ký việc');
    expect(fromLogs.synced_at).toBe(SYNC);
    const typed = resolveTaskHours({ actualHours: 3, logHours: null, logCount: 0, latestLogAt: null });
    expect(typed.fallback).toBe(true);
    expect(typed.value).toBe(3);
    expect(typed.source_label).toContain('chưa có nhật ký');
    const empty = resolveTaskHours({ actualHours: null, logHours: null, logCount: 0, latestLogAt: null });
    expect(empty.value).toBeNull();
  });

  it('maps spend, leads and CPL only when this client has performance', () => {
    const totals = performanceTotals([
      camp({ channel: 'meta', external_campaign_id: 'a', spend: 1000, leads_crm: 4, leads_platform: 10 }),
    ]);
    const spend = overlayKpi({ name: 'Tổng chi ads', unit: 'đ', stored: null, hasPerformance: true, totals });
    expect(spend.fallback).toBe(false);
    expect(spend.value).toBe(1000);
    const leads = overlayKpi({ name: 'Lead thô', unit: 'lead', stored: null, hasPerformance: true, totals });
    expect(leads.value).toBe(10);
    const valid = overlayKpi({ name: 'Lead hợp lệ', unit: 'lead', stored: 99, hasPerformance: true, totals });
    expect(valid.value).toBe(4);
    const cpl = overlayKpi({ name: 'CPL', unit: 'đ', stored: null, hasPerformance: true, totals });
    expect(cpl.fallback).toBe(false);
    expect(cpl.value).toBe(250);
    const unmapped = overlayKpi({ name: 'Tỷ lệ hài lòng', unit: '%', stored: null, hasPerformance: true, totals });
    expect(unmapped.fallback).toBe(true);
    expect(unmapped.value).toBeNull();
    const offline = overlayKpi({ name: 'Tổng chi ads', unit: 'đ', stored: 8, hasPerformance: false, totals: performanceTotals([]) });
    expect(offline.fallback).toBe(true);
    expect(offline.value).toBe(8);
    expect(classifyKpiMetric('Doanh thu', 'đ')).toBeNull();
  });

  it('keeps funnel actuals empty when the only leads are seed campaigns', () => {
    const seeds = Array.from({ length: 1000 }, (_, i) => ({ channel: 'meta', source: 'meta', campaign_id: `seed-camp-${i + 1}` }));
    expect(usableChildLeads(seeds)).toEqual([]);
    const empty = overlayFunnelRow({
      title: 'Lead hợp lệ',
      funnelKey: 'valid_leads',
      channel: '',
      storedActual: null,
      storedConverted: null,
      campaigns: [],
      childLeads: seeds,
    });
    expect(empty.actual.fallback).toBe(true);
    expect(empty.actual.value).toBeNull();
    const one = overlayFunnelRow({
      title: 'Lead hợp lệ',
      funnelKey: 'valid_leads',
      channel: '',
      storedActual: null,
      storedConverted: null,
      campaigns: [],
      childLeads: [...seeds, { channel: 'facebook', source: 'facebook', campaign_id: 'hub-real' }],
    });
    expect(one.actual.fallback).toBe(false);
    expect(one.actual.value).toBe(1);
    expect(one.actual.source_kind).toBe('crm_leads');
    const bookings = overlayFunnelRow({
      title: 'Lịch hẹn / tư vấn',
      funnelKey: 'bookings',
      channel: '',
      storedActual: null,
      storedConverted: null,
      campaigns: [camp({ channel: 'meta', external_campaign_id: 'a', spend: 10, leads_platform: 5, conversions: 2 })],
      childLeads: [{ channel: 'facebook', source: 'facebook', campaign_id: 'hub-real' }],
    });
    expect(bookings.actual.fallback).toBe(true);
    expect(bookings.actual.value).toBeNull();
  });

  it('still inserts nothing when lead 108 already has the inherited rows', () => {
    const sections = {
      content: { content: { topics: [{ id: 'x', name: '123123', channel: '12312' }] } },
      media: { content: { monthly_budget_rows: [{ channel: '123123123' }] } },
      crm_conversion: { content: { funnel: { valid_leads: 1, bookings: 1, visits: 1, used: 1 } } },
      kpi: { content: { kpis: [{ name: '1', target: '123' }] } },
      work_plan: { content: {} },
      brief: { content: {} },
    };
    const diff = diffInheritedSeed({
      sections,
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
});
