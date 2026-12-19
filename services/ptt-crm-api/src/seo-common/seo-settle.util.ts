import { isSeoSchemaError, seoSchemaErrorInfo, SeoSchemaErrorCode } from './seo-schema-error.util';

export interface SeoDegradedSection {
  section: string;
  pg_code: SeoSchemaErrorCode;
  object: string | null;
}

/**
 * Runs the sections of one response in parallel with Promise.allSettled.
 *  - A section that fails with 42P01/42703 is replaced by its fallback and listed in `degraded`.
 *  - A failure of any other kind is rethrown as is (a real bug, normal handling and logging).
 *  - If every section failed on the schema, the first error is rethrown so the caller answers 503
 *    instead of a 200 with nothing in it.
 */
export async function settleSeoSections<T extends Record<string, unknown>>(
  tasks: { [K in keyof T]: Promise<T[K]> },
  fallbacks: T,
): Promise<{ data: T; degraded: SeoDegradedSection[] }> {
  const keys = Object.keys(tasks) as Array<keyof T & string>;
  const results = await Promise.allSettled(keys.map((key) => tasks[key]));
  const data = {} as T;
  const degraded: SeoDegradedSection[] = [];
  results.forEach((result, index) => {
    const key = keys[index];
    if (result.status === 'fulfilled') {
      data[key] = result.value as T[typeof key];
    }
  });
  const rejected = results
    .map((result, index) => ({ result, key: keys[index] }))
    .filter((entry): entry is { result: PromiseRejectedResult; key: keyof T & string } => entry.result.status === 'rejected');
  const nonSchema = rejected.find((entry) => !isSeoSchemaError(entry.result.reason));
  if (nonSchema) throw nonSchema.result.reason;
  if (rejected.length > 0 && rejected.length === keys.length) throw rejected[0].result.reason;
  for (const { result, key } of rejected) {
    const info = seoSchemaErrorInfo(result.reason)!;
    data[key] = fallbacks[key];
    degraded.push({ section: key, pg_code: info.code, object: info.object });
  }
  return { data, degraded };
}
