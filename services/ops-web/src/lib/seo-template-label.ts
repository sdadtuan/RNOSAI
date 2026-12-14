/** Template names already start with the workflow code. The badge shows the code once. */
export function seoTemplateDisplayName(code: string, name: string): string {
  const trimmed = name.trim();
  const prefix = new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i');
  const clean = trimmed.replace(prefix, '').trim();
  return clean || trimmed;
}
