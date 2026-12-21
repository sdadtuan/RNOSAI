import { LIBRARY_GROUP_ORDER } from '../p13/catalog/catalog-library-xlsx';
import { quoteRowSellAmount } from '../leads-funnel/quote-sheet.util';
import type { QuoteSheetView } from '../leads-funnel/quote-sheet.util';

export type ImplPlanRowDraft = {
  sort_order: number;
  group_code: string;
  group_name: string;
  item_code: string | null;
  title: string;
  qty: number;
  role_id: string | null;
  planned_hours: number;
  source: 'quote' | 'library' | 'custom';
  assignee_staff_id?: number | null;
  deadline?: string | null;
  acceptance_criteria?: string | null;
  notes?: string | null;
};

export type LibraryItemMeta = {
  code: string;
  task: string;
  est_hours: number;
  quote_role_id: string | null;
  group_code: string;
  group_name: string;
};

function groupPrefix(itemCode: string): string {
  return itemCode.split('-')[0]?.toUpperCase() ?? '';
}

function groupDisplayName(code: string, nameFromDb: string): string {
  const trimmed = String(nameFromDb ?? '').trim();
  if (trimmed) return trimmed;
  return code;
}

/** Prefill plan rows from included quote sheet lines; planned_hours = library norm × qty. */
export function prefillRowsFromQuoteSheet(
  sheet: QuoteSheetView,
  libraryByCode: Map<string, LibraryItemMeta>,
): ImplPlanRowDraft[] {
  const rows: ImplPlanRowDraft[] = [];
  let sort = 0;
  for (const group of sheet.groups) {
    for (const line of group.rows) {
      if (!line.included || !line.chargeable) continue;
      const meta = libraryByCode.get(line.item_code);
      const prefix = groupPrefix(line.item_code);
      const groupCode = meta?.group_code ?? prefix;
      const groupName = groupDisplayName(groupCode, meta?.group_name ?? '');
      const normHours = meta?.est_hours ?? line.hours;
      const qty = Number(line.qty) > 0 ? Number(line.qty) : 1;
      const planned = Math.round(normHours * qty * 100) / 100;
      rows.push({
        sort_order: sort,
        group_code: groupCode,
        group_name: groupName,
        item_code: line.item_code,
        title: line.task || meta?.task || line.item_code,
        qty,
        role_id: meta?.quote_role_id ?? null,
        planned_hours: planned,
        source: 'quote',
      });
      sort += 1;
    }
  }
  rows.sort((a, b) => {
    const ai = LIBRARY_GROUP_ORDER.indexOf(a.group_code as (typeof LIBRARY_GROUP_ORDER)[number]);
    const bi = LIBRARY_GROUP_ORDER.indexOf(b.group_code as (typeof LIBRARY_GROUP_ORDER)[number]);
    const ga = ai >= 0 ? ai : 99;
    const gb = bi >= 0 ? bi : 99;
    if (ga !== gb) return ga - gb;
    return a.sort_order - b.sort_order;
  });
  rows.forEach((r, i) => {
    r.sort_order = i;
  });
  return rows;
}

/** Sum sell amounts from included quote rows (library snapshot when present). */
export function quoteSellTotalFromSheet(sheet: QuoteSheetView): number {
  let total = 0;
  for (const group of sheet.groups) {
    for (const row of group.rows) {
      total += quoteRowSellAmount({
        chargeable: row.chargeable,
        included: row.included,
        hours: row.hours,
        qty: row.qty,
        hourly_vnd: row.hourly_vnd,
        amount_vnd: row.amount_vnd,
        pricing_snapshot: row.pricing_snapshot,
      });
    }
  }
  return Math.round(total);
}