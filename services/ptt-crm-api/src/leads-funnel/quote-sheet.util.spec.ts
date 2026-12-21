import { buildLibraryQuoteContext } from '../p13/catalog/catalog-library-quote';
import { stripQuoteSheetRow } from '../p13/catalog/catalog-library-quote';
import {
  assembleQuoteSheet,
  defaultStaffId,
  hourlyFromPosition,
  implementationPlanFromSheet,
  parseQuoteServiceCodes,
  quoteCommercial,
  quoteLineAmount,
  quoteRowSellAmount,
  quoteSheetRowDetail,
  quoteSheetRoleLabel,
  quoteUnitLabel,
  readStoredQuoteSheet,
  stripQuoteSheetView,
  type QuoteSheetItem,
  type QuoteSheetStaff,
} from './quote-sheet.util';

const staff: QuoteSheetStaff[] = [
  {
    id: 7,
    name: 'An',
    position_code: 'AE',
    position_name: 'Account Executive',
    monthly_salary_vnd: 15_000_000,
    hours_per_month: 176,
    hourly_vnd: hourlyFromPosition(15_000_000, 176),
  },
  {
    id: 8,
    name: 'Bình',
    position_code: 'MKL',
    position_name: 'Marketing Leader',
    monthly_salary_vnd: 18_000_000,
    hours_per_month: 176,
    hourly_vnd: hourlyFromPosition(18_000_000, 176),
  },
];

function item(partial: Partial<QuoteSheetItem> = {}): QuoteSheetItem {
  return {
    code: 'WEB-01-01',
    service_code: 'WEB',
    service_name: 'Website',
    phase_code: 'K',
    phase_name: 'Khởi động',
    task: 'Tiếp nhận handover',
    subtask: 'Đọc brief và chốt phạm vi.',
    role_code: 'am',
    est_hours: 2,
    qty: 1,
    unit: 'times',
    billable: true,
    client_only: false,
    ...partial,
  };
}

describe('quote sheet money', () => {
  it('divides the position salary by monthly hours', () => {
    expect(hourlyFromPosition(15_000_000, 176)).toBe(85227);
    expect(quoteLineAmount(2, 1, 85227)).toBe(170454);
  });

  it('suggests a person from the catalog role position', () => {
    expect(defaultStaffId('am', staff)).toBe(7);
    expect(defaultStaffId('content', staff)).toBe(8);
    expect(defaultStaffId('client', staff)).toBeNull();
  });

  it('prices the small task from the chosen person’s position rate', () => {
    const view = assembleQuoteSheet({
      editable: true,
      services: [],
      staff,
      items: [item()],
      selectedServiceCodes: ['WEB'],
      overrides: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 2, included: true }],
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.staff_id).toBe(7);
    expect(row?.subtask).toBe('Đọc brief và chốt phạm vi.');
    expect(row?.amount_vnd).toBe(170454);
    expect(view.total_vnd).toBe(170454);
  });

  it('keeps at most four catalog services', () => {
    expect(parseQuoteServiceCodes('WEB,SEO,ADS,CRM,BOT')).toEqual(['WEB', 'SEO', 'ADS', 'CRM']);
    expect(readStoredQuoteSheet({ service_codes: ['web', 'seo'], lines: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 1.5, included: true }] }).service_codes).toEqual([
      'WEB',
      'SEO',
    ]);
  });

  it('applies promotion before VAT', () => {
    expect(quoteCommercial(170454, 10, 8)).toEqual({
      promo_percent: 10,
      vat_percent: 8,
      promo_vnd: 17045,
      vat_vnd: 12273,
      grand_total_vnd: 165682,
    });
    const view = assembleQuoteSheet({
      editable: true,
      services: [],
      staff,
      items: [item()],
      selectedServiceCodes: ['WEB'],
      overrides: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 2, included: true }],
      promoPercent: 10,
      vatPercent: 8,
    });
    expect(view.total_vnd).toBe(170454);
    expect(view.grand_total_vnd).toBe(165682);
    expect(readStoredQuoteSheet({ service_codes: ['WEB'], lines: [], vat_percent: 8, promo_percent: 10 }).vat_percent).toBe(8);
  });

  it('does not charge client-only work', () => {
    const view = assembleQuoteSheet({
      editable: true,
      services: [],
      staff,
      items: [item({ client_only: true, role_code: 'client' })],
      selectedServiceCodes: ['WEB'],
      overrides: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 2, included: true }],
    });
    expect(view.groups[0]?.rows[0]?.included).toBe(false);
    expect(view.total_vnd).toBe(0);
  });

  it('builds the implementation plan from included quote lines only', () => {
    const view = assembleQuoteSheet({
      editable: false,
      services: [],
      staff,
      items: [item(), item({ code: 'WEB-01-02', task: 'Khách duyệt', client_only: true, role_code: 'client' })],
      selectedServiceCodes: ['WEB'],
      overrides: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 2, included: true }],
    });
    const plan = implementationPlanFromSheet(view);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.lines.map((line) => line.task)).toEqual(['Tiếp nhận handover']);
    expect(plan[0]?.lines[0]).not.toHaveProperty('staff_name');
  });

  it('uses library est_hours not inflated planned_hours for BOT-01-01 sell', () => {
    const library = buildLibraryQuoteContext(
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
      [
        {
          code: 'BOT-01-01',
          task: 'Handover',
          quote_role_id: 'AE',
          role_name: 'Account Executive',
          est_hours: '4.5',
          default_sell_price: '1215000',
        },
      ],
      [{ role_id: 'AE', applied_hourly: '150000' }],
    );
    const view = assembleQuoteSheet({
      editable: true,
      services: [{ code: 'BOT', name: 'Bot', item_count: 1 }],
      staff: [],
      items: [
        {
          code: 'BOT-01-01',
          service_code: 'BOT',
          service_name: 'Bot',
          phase_code: 'setup',
          phase_name: 'Setup',
          task: 'Handover',
          subtask: '',
          role_code: 'AE',
          role_name: 'Account Executive',
          est_hours: 4.5,
          qty: 1,
          unit: 'times',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['BOT'],
      overrides: [{ item_code: 'BOT-01-01', staff_id: null, hours: 4.5, qty: 1, included: true }],
      library,
      libraryTasks: library.tasks,
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.amount_vnd).toBe(1_215_000);
    expect(row?.role_label).toBe('Account Executive');
    expect(view.missing_staff_count).toBe(0);
  });

  it('attaches library sell pricing snapshot on unticked rows without staff', () => {
    const library = buildLibraryQuoteContext(
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
      [
        {
          code: 'BOT-01-01',
          task: 'Handover',
          quote_role_id: 'AE',
          role_name: 'Account Executive',
          est_hours: '4.5',
          default_sell_price: '1336500',
        },
      ],
      [{ role_id: 'AE', applied_hourly: '150000' }],
    );
    const view = assembleQuoteSheet({
      editable: true,
      services: [{ code: 'BOT', name: 'Bot', item_count: 1 }],
      staff: [],
      items: [
        {
          code: 'BOT-01-01',
          service_code: 'BOT',
          service_name: 'Bot',
          phase_code: 'setup',
          phase_name: 'Setup',
          task: 'Handover',
          subtask: '',
          role_code: 'AE',
          role_name: 'Account Executive',
          est_hours: 4.5,
          qty: 1,
          unit: 'times',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['BOT'],
      overrides: [{ item_code: 'BOT-01-01', staff_id: null, hours: 4.5, qty: 1, included: false }],
      library: library,
      libraryTasks: library.tasks,
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.included).toBe(false);
    expect(row?.amount_vnd).toBe(0);
    expect(Number(row?.pricing_snapshot?.sell_unit_vnd ?? 0)).toBe(1_336_500);
    expect(quoteRowSellAmount({ ...row!, included: true })).toBe(1_336_500);
  });

  it('prices BOT-07-02 from stored default sell × qty', () => {
    const library = buildLibraryQuoteContext(
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
      [
        {
          code: 'BOT-07-02',
          task: 'Bot support',
          quote_role_id: 'AE',
          role_name: 'Account Executive',
          est_hours: '2',
          default_sell_price: '1215000',
        },
      ],
      [{ role_id: 'AE', applied_hourly: '150000' }],
    );
    const view = assembleQuoteSheet({
      editable: true,
      services: [{ code: 'BOT', name: 'Bot', item_count: 1 }],
      staff: [],
      items: [
        {
          code: 'BOT-07-02',
          service_code: 'BOT',
          service_name: 'Bot',
          phase_code: 'run',
          phase_name: 'Run',
          task: 'Bot support',
          subtask: '',
          role_code: 'AE',
          role_name: 'Account Executive',
          est_hours: 2,
          qty: 1,
          unit: 'times',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['BOT'],
      overrides: [{ item_code: 'BOT-07-02', staff_id: null, hours: 2, qty: 1, included: true }],
      library,
      libraryTasks: library.tasks,
    });
    expect(view.groups[0]?.rows[0]?.amount_vnd).toBe(1_215_000);
    expect(quoteRowSellAmount(view.groups[0]!.rows[0]!)).toBe(1_215_000);
  });

  it('strips internal quote sheet money for non-privileged viewers', () => {
    const library = buildLibraryQuoteContext(
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
      [
        {
          code: 'BOT-01-02',
          task: 'Bot task',
          quote_role_id: 'AE',
          role_name: 'Account Executive',
          est_hours: '2.5',
        },
      ],
      [{ role_id: 'AE', applied_hourly: '150000' }],
    );
    const view = assembleQuoteSheet({
      editable: true,
      services: [{ code: 'BOT', name: 'Bot', item_count: 1 }],
      staff: [],
      items: [
        {
          code: 'BOT-01-02',
          service_code: 'BOT',
          service_name: 'Bot',
          phase_code: 'setup',
          phase_name: 'Setup',
          task: 'Bot task',
          subtask: '',
          role_code: 'AE',
          role_name: 'Account Executive',
          est_hours: 2.5,
          qty: 1,
          unit: 'times',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['BOT'],
      overrides: [{ item_code: 'BOT-01-02', staff_id: null, hours: 2.5, qty: 1, included: true }],
      library,
      libraryTasks: library.tasks,
    });
    const stripped = stripQuoteSheetView(view, false);
    const row = stripped.groups[0]?.rows[0] as Record<string, unknown>;
    expect(row?.hourly_vnd).toBeUndefined();
    expect(row?.amount_vnd).toBeGreaterThan(0);
    expect(stripQuoteSheetRow(row, false).monthly_salary_vnd).toBeUndefined();
  });

  it('prices included rows from the pricing library (BOT-01-02)', () => {
    const library = buildLibraryQuoteContext(
      { management_fee_pct: '0.08', target_margin_pct: '0.40' },
      [
        {
          code: 'BOT-01-02',
          task: 'Bot task',
          quote_role_id: 'AE',
          role_name: 'Account Executive',
          est_hours: '2.5',
        },
      ],
      [{ role_id: 'AE', applied_hourly: '150000' }],
    );
    const view = assembleQuoteSheet({
      editable: true,
      services: [{ code: 'BOT', name: 'Bot', item_count: 1 }],
      staff: [],
      items: [
        {
          code: 'BOT-01-02',
          service_code: 'BOT',
          service_name: 'Bot',
          phase_code: 'setup',
          phase_name: 'Setup',
          task: 'Bot task',
          subtask: '',
          role_code: 'AE',
          role_name: 'Account Executive',
          est_hours: 2.5,
          qty: 1,
          unit: 'times',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['BOT'],
      overrides: [{ item_code: 'BOT-01-02', staff_id: null, hours: 2.5, qty: 1, included: true }],
      library,
      libraryTasks: library.tasks,
    });
    const row = view.groups[0]?.rows[0];
    expect(row?.amount_vnd).toBe(675000);
    expect(row?.role_label).toBe('Account Executive');
    expect(quoteSheetRoleLabel({ role_code: 'ae', role_name: 'Account Executive' })).toBe('Account Executive');
    expect(row?.pricing_snapshot?.price_snapshot_json.labor_cost).toBe('375000');
  });

  it('fills export description from task_description when subtask is empty', () => {
    expect(
      quoteSheetRowDetail('', 'Gửi danh sách đầu vào (mục Client inputs)', 'Biên bản handover'),
    ).toBe('Gửi danh sách đầu vào (mục Client inputs)');
    const view = assembleQuoteSheet({
      editable: false,
      services: [],
      staff,
      items: [
        {
          ...item(),
          subtask: '',
          task_description: 'Crawl toàn site theo hạng mục spec',
        },
      ],
      selectedServiceCodes: ['WEB'],
      overrides: [{ item_code: 'WEB-01-01', staff_id: 7, hours: 2, included: true }],
    });
    expect(view.groups[0]?.rows[0]?.subtask).toBe('Crawl toàn site theo hạng mục spec');
  });

  it('translates quantity units and the AM role to Vietnamese labels', () => {
    expect(quoteUnitLabel('times')).toBe('lần');
    expect(quoteUnitLabel('month')).toBe('tháng');
    expect(quoteUnitLabel('shoot_day')).toBe('ngày quay');
    expect(quoteUnitLabel('lần')).toBe('lần');
    const view = assembleQuoteSheet({
      editable: false,
      services: [],
      staff,
      items: [item()],
      selectedServiceCodes: ['WEB'],
      overrides: [],
    });
    expect(view.groups[0]?.rows[0]?.unit).toBe('lần');
    expect(view.groups[0]?.rows[0]?.role_label).toBe('AM');
  });
});
