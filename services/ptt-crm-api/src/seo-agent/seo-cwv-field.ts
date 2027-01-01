/** Field CWV is CrUX only. A lab number is never copied into the field value. */
export const CWV_FIELD_MISSING = 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập';

export function cwvFieldNote(fieldValue: number | null, fieldAvailable: boolean): string | null {
  if (fieldAvailable && fieldValue != null) return null;
  return CWV_FIELD_MISSING;
}

export function cwvFieldDisplay(fieldValue: number | null, fieldAvailable: boolean): string {
  const note = cwvFieldNote(fieldValue, fieldAvailable);
  return note ?? String(fieldValue);
}
