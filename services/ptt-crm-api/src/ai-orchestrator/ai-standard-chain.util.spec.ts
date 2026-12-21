import {
  buildQuoteSheetBody,
  fileIsStale,
  missingBeforeCeo,
  quoteWaitState,
  solutionSectionsFromAi,
  solutionWaitState,
  type QuoteCatalogItem,
} from './ai-standard-chain.util';

const item = (code: string, service: string, over: Partial<QuoteCatalogItem> = {}): QuoteCatalogItem => ({
  code, service_code: service, est_hours: 4, default_qty: 1, unit: 'times', billable: true, client_only: false, role_code: 'AM', ...over,
});

describe('ai-standard-chain util', () => {
  it('maps the AI Solution JSON to the CRM Solution sections', () => {
    const s = solutionSectionsFromAi(
      { title: 'GP', executive_overview: 'Tổng quan', strategy: 'Chiến lược', channels: ['Facebook', 'TikTok'], scope_items: ['Fanpage'],
        phases: [{ name: 'Tháng 1', duration: '4 tuần', deliverables: ['Kế hoạch'] }], kpis: [{ name: 'Leads', target: '100' }], assumptions: ['Ngân sách ads do khách trả'] },
      { customer_name: 'ACME', needs: ['Tăng leads'] },
    );
    expect(s.executive_summary).toBe('Tổng quan');
    expect(s.channel_plan).toContain('TikTok');
    expect(s.timeline).toContain('Tháng 1 — 4 tuần: Kế hoạch');
    expect(s.objectives).toContain('Leads: 100');
    expect(s.client_context).toContain('ACME');
    expect(s.risks).toContain('Ngân sách');
  });

  it('builds a quote sheet body from picks, staffs billable lines, caps services at 4', () => {
    const catalog = [item('A1', 'SV1'), item('A2', 'SV1', { unit: 'month' }), item('B1', 'SV2', { billable: false }), item('C1', 'SV3'), item('D1', 'SV4'), item('E1', 'SV5')];
    const out = buildQuoteSheetBody({
      picks: [{ code: 'a1' }, { code: 'A2' }, { code: 'B1' }, { code: 'C1' }, { code: 'D1' }, { code: 'E1' }, { code: 'ZZ' }],
      catalog, staffId: 501, months: 3,
    });
    expect(out.body.service_codes).toEqual(['SV1', 'SV2', 'SV3', 'SV4']);
    expect(out.missing.some((m) => m.startsWith('ZZ'))).toBe(true);
    expect(out.missing.some((m) => m.startsWith('E1'))).toBe(true);
    const a2 = out.body.lines.find((l) => l.item_code === 'A2')!;
    expect(a2.qty).toBe(3);
    expect(a2.staff_id).toBe(501);
    const b1 = out.body.lines.find((l) => l.item_code === 'B1')!;
    expect(b1.included).toBe(false);
    expect(b1.staff_id).toBeNull();
    expect(out.included).toBe(4);
  });

  it('reads the Solution and quote markers written by the human screens', () => {
    expect(solutionWaitState({ handoff_status: 'released' })).toBe('waiting_sales');
    expect(solutionWaitState({ handoff_status: 'released', solution_approved_at: '2026-12-17' })).toBe('approved');
    expect(solutionWaitState({ handoff_status: 'with_solution', solution_revision_note: 'Sửa KPI' })).toBe('edits_requested');
    expect(solutionWaitState({ handoff_status: '' })).toBe('unexpected');
    expect(quoteWaitState({ quote_sent_back_at: '2026-12-17' })).toBe('waiting_ceo');
    expect(quoteWaitState({ quote_change_note: 'Giảm giá' })).toBe('edits_requested');
    expect(quoteWaitState({ quote_approved_at: '2026-12-17', quote_sent_back_at: '2026-12-17' })).toBe('approved');
    expect(quoteWaitState({})).toBe('not_sent');
  });

  it('lists every missing file before the CEO step', () => {
    expect(missingBeforeCeo({ hasSolution: true, hasQuoteFile: true, hasContractFile: true, includedCount: 2, missingStaffCount: 0 })).toEqual([]);
    const miss = missingBeforeCeo({ hasSolution: false, hasQuoteFile: false, hasContractFile: false, includedCount: 0, missingStaffCount: 1 });
    expect(miss).toHaveLength(5);
  });

  it('marks files made before the last sheet change as stale', () => {
    expect(fileIsStale(null, null)).toBe(true);
    expect(fileIsStale('2026-12-17T10:00:00Z', '2026-12-17T11:00:00Z')).toBe(true);
    expect(fileIsStale('2026-12-17T12:00:00Z', '2026-12-17T11:00:00Z')).toBe(false);
  });

  it('treats downstream quote/contract/implementation markers as approved for stage catch-up', () => {
    expect(solutionWaitState({ handoff_status: '', quote_approved_at: '2026-12-21T06:26:00Z' })).toBe('approved');
    expect(solutionWaitState({ handoff_status: '', contract_created_at: '2026-12-21T06:26:22Z' })).toBe('approved');
    expect(solutionWaitState({ handoff_status: '', implementation_status: 'trien_khai' })).toBe('approved');
    expect(quoteWaitState({ contract_created_at: '2026-12-21T06:26:22Z' })).toBe('approved');
    expect(quoteWaitState({}, 'trien_khai')).toBe('approved');
    expect(quoteWaitState({}, 'contract')).toBe('approved');
  });
});
