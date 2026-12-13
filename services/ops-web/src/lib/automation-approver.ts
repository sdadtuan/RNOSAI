export function isAutomationApprover(staff: { position_code?: string | null } | null | undefined): boolean {
  const code = String(staff?.position_code ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
  return code === 'ceo' || code.startsWith('ceo-') || code.startsWith('ceo_') || code === 'mkl';
}
