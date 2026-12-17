export type ImplPlanRowInput = {
  id?: number;
  sort_order?: number;
  group_code?: string | null;
  group_name?: string | null;
  item_code?: string | null;
  // draft-only; resolved from stored rows on save
  title: string;
  qty?: number;
  role_id?: string | null;
  assignee_staff_id?: number | null;
  deadline?: string | null;
  deadline_at?: string | null;
  due_locked?: boolean;
  acceptance_criteria?: string | null;
  notes?: string | null;
  planned_hours?: number | null;
  source?: string;
  /** Indexes into the same submitted row list. Saved as predecessor_row_ids. */
  predecessor_indexes?: number[] | null;
};

export function nextPlanVersionLabel(current: string): string {
  const parts = String(current ?? '1.0')
    .trim()
    .split('.');
  const major = Number(parts[0] ?? 1) || 1;
  const minor = Number(parts[1] ?? 0) || 0;
  return `${major}.${minor + 1}`;
}

export function validatePlanSubmitRows(rows: ImplPlanRowInput[]): string[] {
  const errors: string[] = [];
  if (!rows.length) errors.push('Kế hoạch cần ít nhất một dòng công việc.');
  rows.forEach((row, index) => {
    const line = index + 1;
    if (!row.title?.trim()) errors.push(`Dòng ${line}: thiếu đầu công việc.`);
    const hours = Number(row.planned_hours);
    if (!Number.isFinite(hours) || hours <= 0) errors.push(`Dòng ${line}: giờ kế hoạch phải > 0.`);
    if (!row.assignee_staff_id) errors.push(`Dòng ${line}: chưa chọn người thực hiện.`);
    if (!String(row.acceptance_criteria ?? '').trim()) errors.push(`Dòng ${line}: thiếu nghiệm thu.`);
  });
  return errors;
}

export const IMPL_PLAN_EDITABLE_STATUSES = new Set(['draft']);

export function resolveImplPlanRowSource(input: { source?: string }, itemCode: string): string {
  if (input.source && ['quote', 'library', 'custom'].includes(input.source)) return input.source;
  if (itemCode) return 'library';
  return 'custom';
}
export const IMPL_PROJECT_PLAN_MIN_STATUS = new Set([
  'DA_NHAN_LEADER',
  'DANG_LAP_KE_HOACH',
  'CHO_CEO_DUYET_KE_HOACH',
  'DA_DUYET_KE_HOACH',
]);

export function resolveCurrentPlanVersionFocus(bundle: {
  editable: { status: string } | null;
  submitted: { status: string } | null;
  returned: { status: string } | null;
  effective: { status: string } | null;
}): { status: string } | null {
  return bundle.editable ?? bundle.submitted ?? bundle.returned ?? bundle.effective;
}

export type ImplPlanVersionRef = { id: number; status: string; version_label?: string };

/** Newest plan version by primary key (not effective / returned priority). */
export function newestPlanVersionById<T extends ImplPlanVersionRef>(versions: T[]): T | null {
  if (!versions.length) return null;
  return versions.reduce((best, v) => (v.id > best.id ? v : best));
}

export function canReviseAfterReturn(
  mayLeaderEdit: boolean,
  versions: ImplPlanVersionRef[],
  editable: { status: string } | null,
): boolean {
  if (!mayLeaderEdit || editable) return false;
  const current = newestPlanVersionById(versions);
  return current?.status === 'returned';
}