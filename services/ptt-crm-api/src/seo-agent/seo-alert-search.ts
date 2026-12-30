const VI_FROM = 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ';
const VI_TO = 'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd';

export function normalizeAlertTitleQuery(raw: string | null | undefined): string {
  return String(raw ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ');
}

export function foldVietnamese(raw: string): string {
  const lower = normalizeAlertTitleQuery(raw).toLowerCase();
  let out = '';
  for (const char of lower) {
    const idx = VI_FROM.indexOf(char);
    out += idx >= 0 ? VI_TO[idx] : char;
  }
  return out;
}

export function alertTitleSearchSql(paramIndex: number, foldedIndex: number): string {
  return `(
    regexp_replace(i.title, '\\s+', ' ', 'g') ILIKE $${paramIndex} ESCAPE '\\'
    OR translate(lower(regexp_replace(i.title, '\\s+', ' ', 'g')), '${VI_FROM}', '${VI_TO}') ILIKE $${foldedIndex} ESCAPE '\\'
    OR COALESCE(i.external_ref, '') ILIKE $${paramIndex} ESCAPE '\\'
    OR COALESCE(s.domain, '') ILIKE $${paramIndex} ESCAPE '\\'
    OR COALESCE(i.workflow_code, '') ILIKE $${paramIndex} ESCAPE '\\'
    OR COALESCE(i.summary, '') ILIKE $${paramIndex} ESCAPE '\\'
    OR COALESCE(i.payload_json->>'detail', '') ILIKE $${paramIndex} ESCAPE '\\'
    OR COALESCE(i.payload_json::text, '') ILIKE $${paramIndex} ESCAPE '\\'
    OR regexp_replace(i.title, '\\s+', ' ', 'g') ILIKE $${paramIndex} ESCAPE '\\'
  )`;
}

export const VI_FOLD_FROM = VI_FROM;
export const VI_FOLD_TO = VI_TO;
