/** Display copy for the read-only audit panel. */

export function learningLabel(status: string | null | undefined): string {
  const value = (status || '').trim().toUpperCase();
  if (value === 'LEARNING' || value === 'SUCCESS' || value === 'FAIL') return value;
  return 'UNKNOWN — chưa đủ trường, không coi là đã thoát learning';
}

export function cooldownLabel(until: string | null | undefined): string {
  if (!until) return 'Chưa có lần sửa lớn';
  return `cooldown_until ${until}`;
}
