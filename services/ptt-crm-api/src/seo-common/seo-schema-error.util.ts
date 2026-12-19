/**
 * Postgres errors that mean the seo_aeo schema on this database is behind the code:
 *  - 42P01 undefined_table  (relation "seo_aeo.seo_cwv_snapshots" does not exist)
 *  - 42703 undefined_column (column "conversions" does not exist)
 * Every other error is a real bug and must keep its normal handling.
 */
export const SEO_SCHEMA_ERROR_CODES = ['42P01', '42703'] as const;

export type SeoSchemaErrorCode = (typeof SEO_SCHEMA_ERROR_CODES)[number];

export interface SeoSchemaErrorInfo {
  code: SeoSchemaErrorCode;
  /** Table (42P01) or column (42703) name only, never the SQL text. */
  object: string | null;
}

function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export function isSeoSchemaError(error: unknown): boolean {
  const code = codeOf(error);
  return code !== null && (SEO_SCHEMA_ERROR_CODES as readonly string[]).includes(code);
}

/** Pulls the missing object name out of the Postgres message, e.g. `relation "seo_aeo.seo_cwv_snapshots" does not exist`. */
export function seoSchemaErrorInfo(error: unknown): SeoSchemaErrorInfo | null {
  if (!isSeoSchemaError(error)) return null;
  const message = String((error as { message?: unknown }).message ?? '');
  const match = /(?:relation|column|table)\s+"([^"]{1,120})"/i.exec(message);
  return { code: codeOf(error) as SeoSchemaErrorCode, object: match ? match[1] : null };
}
