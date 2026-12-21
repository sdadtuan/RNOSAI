import ExcelJS from 'exceljs';
import { assembleQuoteSheet } from '../leads-funnel/quote-sheet.util';
import { prefillRowsFromQuoteSheet, quoteSellTotalFromSheet } from './impl-plan-prefill.util';
import {
  calcImplPlanCostSummary,
  freeHoursRemaining,
  realCostVndForRow,
  stripCostFromPlanPayload,
} from './impl-plan-cost.util';
import { nextPlanVersionLabel, resolveImplPlanRowSource, validatePlanSubmitRows } from './impl-plan-version.util';
import {
  assertImplPlanXlsxHeaders,
  buildImplPlanMarketingXlsx,
  HEADERS,
  IMPL_PLAN_XLSX_HEADER_ROW,
  IMPL_PLAN_XLSX_SECTION_ROW,
  IMPL_PLAN_XLSX_TITLE,
  implPlanXlsxMergeKeys,
  loadTemplateWorksheetForTest,
} from './impl-plan-xlsx';
import { deadlineToXlsxDdMmYyyy, formatImplPlanDate, formatImplPlanTimestamp } from './impl-plan-date.util';
import {
  IMPL_PLAN_EDITABLE_STATUSES,
  canReviseAfterReturn,
  newestPlanVersionById,
} from './impl-plan-version.util';
import { resolveKeHoachTemplatePath } from './impl-plan-xlsx';

describe('prefill from quote rows', () => {
  it('planned_hours = norm est_hours × qty', () => {
    const view = assembleQuoteSheet({
      editable: false,
      services: [],
      staff: [],
      items: [
        {
          code: 'ADS-01-01',
          service_code: 'ADS',
          service_name: 'Ads',
          phase_code: 'K',
          phase_name: 'Khởi động',
          task: 'Task A',
          subtask: '',
          role_code: 'ads',
          est_hours: 2,
          qty: 3,
          unit: 'lần',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['ADS'],
      overrides: [{ item_code: 'ADS-01-01', staff_id: null, hours: 2, qty: 3, included: true }],
      library: null,
    });
    const lib = new Map([
      [
        'ADS-01-01',
        {
          code: 'ADS-01-01',
          task: 'Task A',
          est_hours: 2.5,
          quote_role_id: 'ADS',
          group_code: 'ADS',
          group_name: 'Quảng cáo',
        },
      ],
    ]);
    const rows = prefillRowsFromQuoteSheet(view, lib);
    expect(rows).toHaveLength(1);
    expect(rows[0].planned_hours).toBe(7.5);
    expect(rows[0].source).toBe('quote');
  });
});

describe('free hours with standard 198', () => {
  it('subtracts committed elsewhere and this plan hours (clamped)', () => {
    const { free_hours, overload } = freeHoursRemaining(198, 120, 90);
    expect(free_hours).toBe(0);
    expect(overload).toBe(true);
    const ok = freeHoursRemaining(198, 40, 30);
    expect(ok.free_hours).toBe(128);
    expect(ok.overload).toBe(false);
  });
});

describe('impl plan date serialization', () => {
  it('formats JS Date as YYYY-MM-DD not Date.toString', () => {
    expect(formatImplPlanDate(new Date('2026-11-27T00:00:00'))).toBe('2026-11-27');
    expect(formatImplPlanDate('Fri Nov 27 2026')).toBeNull();
    expect(formatImplPlanDate('2026-11-27')).toBe('2026-11-27');
  });
  it('formats timestamps as ISO 8601', () => {
    const iso = formatImplPlanTimestamp(new Date('2026-11-23T09:05:17+07:00'));
    expect(iso).toMatch(/^2026-11-23T/);
    expect(formatImplPlanTimestamp('Mon Nov 23 2026 16:05:17 GMT+0700 (Indochina Time)')).toMatch(/^2026-11-23T/);
  });
  it('formats deadline for xlsx dd/mm/yyyy', () => {
    expect(deadlineToXlsxDdMmYyyy('2026-11-27')).toBe('27/11/2026');
  });
});

describe('can_revise capability', () => {
  it('is true only when newest version by id is returned', () => {
    expect(
      canReviseAfterReturn(
        true,
        [
          { id: 10, status: 'approved', version_label: '1.0' },
          { id: 20, status: 'returned', version_label: '1.1' },
        ],
        null,
      ),
    ).toBe(true);

    expect(
      canReviseAfterReturn(
        true,
        [{ id: 10, status: 'approved', version_label: '1.0' }],
        null,
      ),
    ).toBe(false);

    expect(
      canReviseAfterReturn(
        true,
        [
          { id: 10, status: 'approved', version_label: '1.2' },
          { id: 15, status: 'returned', version_label: '1.1' },
          { id: 20, status: 'submitted', version_label: '1.3' },
        ],
        null,
      ),
    ).toBe(false);

    expect(canReviseAfterReturn(true, [{ id: 5, status: 'returned', version_label: '1.0' }], { status: 'draft' })).toBe(
      false,
    );
  });
});

describe('current_version selection', () => {
  it('picks highest id after CR returned then revise and approve', () => {
    const versions = [
      { id: 30, status: 'returned', version_label: '1.3', is_change_request: true },
      { id: 31, status: 'approved', version_label: '1.4' },
    ];
    const current = newestPlanVersionById(versions);
    expect(current?.version_label).toBe('1.4');
    expect(current?.status).toBe('approved');
    expect(canReviseAfterReturn(true, versions, null)).toBe(false);
  });
});

describe('plan row source', () => {
  it('library for item_code without quote source', () => {
    expect(resolveImplPlanRowSource({}, 'ADS-01-01')).toBe('library');
    expect(resolveImplPlanRowSource({ source: 'quote' }, 'ADS-01-01')).toBe('quote');
    expect(resolveImplPlanRowSource({}, '')).toBe('custom');
  });
});

describe('editable plan statuses', () => {
  it('only draft is editable', () => {
    expect(IMPL_PLAN_EDITABLE_STATUSES.has('draft')).toBe(true);
    expect(IMPL_PLAN_EDITABLE_STATUSES.has('returned')).toBe(false);
  });
});

describe('cost fallback salary → applied_hourly', () => {
  it('uses salary / standard hours when set', () => {
    expect(realCostVndForRow(10, 19_800_000, 198, 500_000)).toBe(1_000_000);
  });
  it('falls back to applied hourly', () => {
    expect(realCostVndForRow(10, null, 198, 120_000)).toBe(1_200_000);
  });
  it('estimates unassigned rows from role applied hourly only', () => {
    const summary = calcImplPlanCostSummary(
      [{ planned_hours: 5, assignee_staff_id: null, monthly_salary_vnd: null, role_applied_hourly: 80_000 }],
      1_000_000,
      198,
    );
    expect(summary.total_cost_vnd).toBe(400_000);
  });
  it('computes margin', () => {
    const summary = calcImplPlanCostSummary(
      [
        {
          planned_hours: 10,
          assignee_staff_id: 1,
          monthly_salary_vnd: 19_800_000,
          role_applied_hourly: 100_000,
        },
      ],
      5_000_000,
      198,
    );
    expect(summary.total_cost_vnd).toBe(1_000_000);
    expect(summary.expected_margin_vnd).toBe(4_000_000);
    expect(summary.expected_margin_pct).toBeCloseTo(0.8, 5);
  });
});

describe('strip cost for non-CEO payload', () => {
  it('removes cost_summary and row money fields', () => {
    const stripped = stripCostFromPlanPayload({
      plan_id: 1,
      cost_summary: { total_cost_vnd: 9 },
      rows: [{ title: 'x', real_cost_vnd: 1, hourly_vnd: 2 }],
    });
    expect(stripped).not.toHaveProperty('cost_summary');
    expect((stripped as { rows: Array<Record<string, unknown>> }).rows[0]).not.toHaveProperty('real_cost_vnd');
  });
});

describe('submit validation', () => {
  it('requires assignee, hours, acceptance (deadline computed on submit)', () => {
    const errors = validatePlanSubmitRows([
      { title: 'A', planned_hours: 0, assignee_staff_id: null, deadline: null, acceptance_criteria: '' },
    ]);
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(errors.some((e) => e.includes('chưa chọn người'))).toBe(true);
  });
});

describe('version labels', () => {
  it('bumps minor version 1.0 → 1.1', () => {
    expect(nextPlanVersionLabel('1.0')).toBe('1.1');
    expect(nextPlanVersionLabel('1.1')).toBe('1.2');
  });
});

describe('change request keeps effective until approve (logic)', () => {
  it('effective id unchanged while new draft exists', () => {
    const effectiveId = 10;
    const versions = [
      { id: 10, status: 'approved' },
      { id: 11, status: 'draft', is_change_request: true },
    ];
    const currentEffective = versions.find((v) => v.id === effectiveId);
    expect(currentEffective?.status).toBe('approved');
    const editable = versions.find((v) => v.status === 'draft');
    expect(editable?.is_change_request).toBe(true);
  });
});

describe('xlsx headers without cost columns', () => {
  it('generates workbook with required headers only', async () => {
    const buf = await buildImplPlanMarketingXlsx(
      {
        project_code: 'PTT-L1',
        leader_name: 'Leader',
        version_label: '1.0',
        status_line: 'ĐÃ CEO PHÊ DUYỆT',
      },
      [
        {
          group_code: 'ADS',
          group_name: 'Quảng cáo',
          title: 'Task',
          qty: 1,
          assignee_name: 'NV',
          deadline: '2026-12-01',
          acceptance_criteria: 'OK',
          notes: '',
        },
        {
          group_code: 'WEB',
          group_name: 'Website',
          title: 'Task B',
          qty: 2,
          assignee_name: 'NV2',
          deadline: '2026-11-27',
          acceptance_criteria: 'OK',
          notes: '',
        },
      ],
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
    const sheet = wb.getWorksheet('KE HOACH MARKETING');
    expect(sheet).toBeTruthy();
    assertImplPlanXlsxHeaders(sheet!);
    expect(String(sheet!.getCell('A1').value)).toBe(IMPL_PLAN_XLSX_TITLE);
    expect(String(sheet!.getCell(IMPL_PLAN_XLSX_SECTION_ROW, 1).value)).toBe('DANH SÁCH CÔNG VIỆC THEO NHÓM');
    const merges = implPlanXlsxMergeKeys(sheet!);
    expect(merges).toEqual(expect.arrayContaining(['A1:G2', 'A3:G3', `A${IMPL_PLAN_XLSX_SECTION_ROW}:G${IMPL_PLAN_XLSX_SECTION_ROW}`]));
    const headerRow = sheet!.getRow(IMPL_PLAN_XLSX_HEADER_ROW);
    for (const h of HEADERS) {
      const texts: string[] = [];
      headerRow.eachCell((cell) => texts.push(String(cell.text ?? cell.value ?? '')));
      expect(texts.join(' ')).toMatch(new RegExp(h.split(' ')[0], 'i'));
    }
    expect(String(sheet!.getCell(7, 1).value)).toBe('01  /  QUẢNG CÁO');
    expect(String(sheet!.getCell(9, 1).value)).toBe('02  /  WEBSITE');
    expect(String(sheet!.getCell(8, 1).value)).toBe('01');
    expect(String(sheet!.getCell(8, 5).value)).toBe('01/12/2026');
    const forbidden = ['CHI PHÍ', 'LƯƠNG', 'MARGIN', 'COST'];
    for (let col = 1; col <= 12; col += 1) {
      const v = String(headerRow.getCell(col).text ?? '').toUpperCase();
      for (const f of forbidden) expect(v).not.toContain(f);
    }
    expect(resolveKeHoachTemplatePath()).toBeTruthy();
    expect(String(sheet!.getCell('A1').font?.name)).toBe('Carlito');
    expect(sheet!.getColumn(2).width).toBe(36);
    const freeze = sheet!.views?.[0] as { ySplit?: number; topLeftCell?: string } | undefined;
    expect(freeze?.ySplit).toBe(6);
    expect(freeze?.topLeftCell).toBe('A7');
    const totalRow = 12;
    expect(sheet!.rowCount).toBe(totalRow);
    const cCell = sheet!.getCell(totalRow, 3);
    const cFormula = (cCell.value as { formula?: string } | null)?.formula ?? cCell.formula;
    expect(String(cFormula)).toMatch(/COUNTA\(B\d+:B\d+\)\+COUNTA\(B\d+:B\d+\)/);
    const fCell = sheet!.getCell(totalRow, 6);
    const fFormula = (fCell.value as { formula?: string } | null)?.formula ?? fCell.formula;
    expect(String(fFormula)).toMatch(/^SUM\(C\d+:C\d+(,C\d+:C\d+)+\)$/);
    expect(String(sheet!.getCell(totalRow, 1).font?.bold)).toBe('true');
    expect(String(sheet!.getCell(totalRow - 1, 1).value ?? '')).toBe('');
    expect(sheet!.getColumn(1).width).toBeCloseTo(9, 0);
    const tpl = await loadTemplateWorksheetForTest();
    expect(tpl).toBeTruthy();
    const tplMerges = implPlanXlsxMergeKeys(tpl!);
    expect(tplMerges).toContain('A1:G2');
    expect(String(tpl!.getCell('A1').font?.name)).toBe('Carlito');
    expect(tpl!.getColumn(1).width).toBe(9);
  });

  async function assertXlsxTotalsLayout(buf: Buffer, expectedTotalRow: number) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
    const sheet = wb.getWorksheet('KE HOACH MARKETING');
    expect(sheet).toBeTruthy();
    const colA = sheet!.getColumn(1);
    expect(colA.width ?? sheet!.columns?.[0]?.width).toBeCloseTo(9, 0);

    let totalLabelCount = 0;
    sheet!.eachRow((row, rowNumber) => {
      const label = String(row.getCell(1).text ?? row.getCell(1).value ?? '').trim();
      if (label === 'TỔNG SỐ ĐẦU CÔNG VIỆC') totalLabelCount += 1;
      if (rowNumber > expectedTotalRow) {
        for (let col = 1; col <= 7; col += 1) {
          const text = String(row.getCell(col).text ?? row.getCell(col).value ?? '').trim();
          if (text) throw new Error(`stale value after totals at ${rowNumber},${col}: ${text}`);
        }
      }
    });
    expect(totalLabelCount).toBe(1);
    expect(sheet!.rowCount).toBe(expectedTotalRow);

    const merges = implPlanXlsxMergeKeys(sheet!);
    expect(merges).not.toContain('A18:B18');
    expect(merges).not.toContain('D18:E18');
    expect(merges).toEqual(
      expect.arrayContaining([`A${expectedTotalRow}:B${expectedTotalRow}`, `D${expectedTotalRow}:E${expectedTotalRow}`]),
    );

    const spacer = sheet!.getRow(expectedTotalRow - 1);
    for (let c = 1; c <= 7; c += 1) {
      expect(String(spacer.getCell(c).value ?? '')).toBe('');
      expect(Object.keys(spacer.getCell(c).style ?? {}).length).toBe(0);
    }

    const totalCell = sheet!.getCell(expectedTotalRow, 1);
    expect(String(totalCell.font?.name)).toBe('Carlito');
    expect(String(totalCell.font?.bold)).toBe('true');
    const fillArgb =
      (totalCell.fill as { fgColor?: { argb?: string } } | undefined)?.fgColor?.argb ??
      (totalCell.fill as { pattern?: string; fgColor?: { argb?: string } })?.fgColor?.argb;
    expect(String(fillArgb).toUpperCase()).toBe('FFE9F2F6');
  }

  it('5 groups / 6 rows: single totals row, spacer 18, no stale template row 18', async () => {
    const mk = (code: string, name: string, title: string) => ({
      group_code: code,
      group_name: name,
      title,
      qty: 1,
      assignee_name: 'NV',
      deadline: '2026-12-01',
      acceptance_criteria: 'OK',
      notes: '',
    });
    const rows = [
      mk('G1', 'Nhóm 1', 'T1'),
      mk('G2', 'Nhóm 2', 'T2'),
      mk('G3', 'Nhóm 3', 'T3'),
      mk('G4', 'Nhóm 4', 'T4'),
      mk('G5', 'Nhóm 5', 'T5'),
      mk('G5', 'Nhóm 5', 'T5b'),
    ];

    const buf = await buildImplPlanMarketingXlsx(
      {
        project_code: 'PTT-L5',
        leader_name: 'Leader',
        version_label: '1.0',
        status_line: 'ĐÃ CEO PHÊ DUYỆT',
      },
      rows,
    );
    await assertXlsxTotalsLayout(buf, 19);
  });

  it('1 group / 1 row: totals at row 10', async () => {
    const buf = await buildImplPlanMarketingXlsx(
      {
        project_code: 'PTT-L1',
        leader_name: 'Leader',
        version_label: '1.1',
        status_line: 'CHỜ CEO PHÊ DUYỆT',
      },
      [
        {
          group_code: 'ADS',
          group_name: 'Quảng cáo',
          title: 'Only task',
          qty: 1,
          assignee_name: 'NV',
          deadline: '2026-12-01',
          acceptance_criteria: 'OK',
          notes: '',
        },
      ],
    );
    await assertXlsxTotalsLayout(buf, 10);
  });
});

describe('quote sell total from sheet', () => {
  it('sums included rows', () => {
    const view = assembleQuoteSheet({
      editable: false,
      services: [],
      staff: [],
      items: [
        {
          code: 'WEB-01-01',
          service_code: 'WEB',
          service_name: 'Web',
          phase_code: 'K',
          phase_name: 'P',
          task: 'T',
          subtask: '',
          role_code: 'dev',
          est_hours: 1,
          qty: 1,
          unit: 'lần',
          billable: true,
          client_only: false,
        },
      ],
      selectedServiceCodes: ['WEB'],
      overrides: [
        {
          item_code: 'WEB-01-01',
          staff_id: null,
          hours: 1,
          qty: 1,
          included: true,
          pricing_snapshot: {
            amount_vnd: 2_000_000,
            hours_snapshot: '1',
            cost_snapshot: '0',
            sell_unit_vnd: '2000000',
            price_snapshot_json: {
              source: 'library',
              hourly_rate: '0',
              labor_cost: '0',
              management_fee: '0',
              sell_price: '2000000',
              management_fee_pct: '0',
              margin_pct: '0',
              pricing_mode: 'auto',
            },
            catalog_snapshot_json: { code: 'WEB-01-01', task: 'T', quote_role_id: 'dev' },
          },
        },
      ],
      library: null,
    });
    expect(quoteSellTotalFromSheet(view)).toBe(2_000_000);
  });
});