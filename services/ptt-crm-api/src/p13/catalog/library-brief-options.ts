/** Active P13 library groups for Sales Discovery brief + quote selection (data-driven). */

export type LibraryBriefPickerService = {
  slug: string;
  name: string;
  brief_category_key?: string | null;
  brief_category_title?: string | null;
  brief_category_sort?: number | null;
};

export function normalizeLibraryBriefCode(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase();
}

/** Group active library services under DB brief categories (multi-column picker). */
export function groupLibraryBriefServices<T extends LibraryBriefPickerService>(
  services: T[],
): Array<{ key: string; title: string; services: T[] }> {
  if (!services.length) return [];
  const buckets = new Map<string, { key: string; title: string; sort: number; services: T[] }>();
  for (const svc of services) {
    const key = String(svc.brief_category_key ?? 'other').trim() || 'other';
    const title = String(svc.brief_category_title ?? 'Danh mục dịch vụ').trim() || 'Danh mục dịch vụ';
    const sort = Number(svc.brief_category_sort);
    const sortKey = Number.isFinite(sort) ? sort : 9999;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, title, sort: sortKey, services: [] };
      buckets.set(key, bucket);
    }
    bucket.services.push(svc);
  }
  return [...buckets.values()]
    .sort((left, right) => left.sort - right.sort || left.key.localeCompare(right.key))
    .map(({ key, title, services: groupServices }) => ({ key, title, services: groupServices }));
}

/** Active library tasks per brief group (selectable brief children — not phase headings). */
export const LIBRARY_BRIEF_ITEMS_SQL = `SELECT upper(trim(g.code)) AS service_code,
       i.id AS item_id,
       i.code AS item_code,
       i.task AS task_name
  FROM crm_service_groups g
  JOIN crm_services s ON s.group_id = g.id AND s.is_active
  JOIN crm_service_items i ON i.service_id = s.id AND i.is_active
  JOIN crm_service_phases ph ON ph.code = i.phase_code
 WHERE g.is_active
 ORDER BY g.brief_category_sort NULLS LAST, g.sort_order NULLS LAST, g.code, ph.seq, i.sort_order, i.code`;

/** @deprecated Options API uses LIBRARY_BRIEF_ITEMS_SQL; kept for migration references only. */
export const LIBRARY_BRIEF_PHASES_SQL = LIBRARY_BRIEF_ITEMS_SQL;

export const LIBRARY_BRIEF_GROUPS_SQL = `SELECT g.code,
       g.name,
       g.sort_order,
       g.brief_category_key,
       g.brief_category_title,
       g.brief_category_sort
  FROM crm_service_groups g
 WHERE g.is_active
 ORDER BY g.brief_category_sort NULLS LAST, g.sort_order NULLS LAST, g.code`;

export const EXPAND_BRIEF_CODES_TO_ITEM_CODES_SQL = `WITH incoming AS (
    SELECT trim(code) AS raw, upper(trim(code)) AS code FROM unnest($1::text[]) AS code
   ),
   via_item AS (
    SELECT DISTINCT upper(trim(i.code)) AS item_code
      FROM incoming inc
      JOIN crm_service_items i
        ON i.is_active
       AND lower(inc.raw) ~ '^item:[0-9]+$'
       AND i.id = (substring(inc.raw from 6)::bigint)
   ),
   via_phase AS (
    SELECT DISTINCT upper(trim(i.code)) AS item_code
      FROM incoming inc
      JOIN crm_service_groups g
        ON g.is_active
       AND lower(inc.raw) ~ '^phase:[^:]+:[^:]+$'
       AND upper(trim(g.code)) = upper(trim(split_part(substring(inc.raw from 7), ':', 1)))
      JOIN crm_services s ON s.group_id = g.id AND s.is_active
      JOIN crm_service_items i ON i.service_id = s.id AND i.is_active
       AND i.phase_code = split_part(substring(inc.raw from 7), ':', 2)
   )
   SELECT item_code FROM (
     SELECT * FROM via_item
     UNION
     SELECT * FROM via_phase
   ) merged
   ORDER BY item_code`;

export const EXPAND_BRIEF_CODES_TO_SERVICES_SQL = `WITH incoming AS (
    SELECT trim(code) AS raw, upper(trim(code)) AS code FROM unnest($1::text[]) AS code
   ),
   via_item AS (
    SELECT DISTINCT upper(trim(g.code)) AS service_code, g.sort_order, s.sort_order AS svc_sort
      FROM incoming inc
      JOIN crm_service_items i
        ON i.is_active
       AND lower(inc.raw) ~ '^item:[0-9]+$'
       AND i.id = (substring(inc.raw from 6)::bigint)
      JOIN crm_services s ON s.id = i.service_id AND s.is_active
      JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active
   ),
   via_phase AS (
    SELECT DISTINCT upper(trim(g.code)) AS service_code, g.sort_order, s.sort_order AS svc_sort
      FROM incoming inc
      JOIN crm_service_groups g
        ON g.is_active
       AND lower(inc.raw) ~ '^phase:[^:]+:[^:]+$'
       AND upper(trim(g.code)) = upper(trim(split_part(substring(inc.raw from 7), ':', 1)))
      JOIN crm_services s ON s.group_id = g.id AND s.is_active
   ),
   via_group AS (
    SELECT DISTINCT upper(trim(s.code)) AS service_code, g.sort_order, s.sort_order AS svc_sort
      FROM incoming inc
      JOIN crm_service_groups g ON upper(trim(g.code)) = inc.code AND g.is_active
      JOIN crm_services s ON s.group_id = g.id AND s.is_active
     WHERE lower(inc.raw) !~ '^(scope:|phase:|item:)'
   ),
   direct AS (
    SELECT DISTINCT upper(trim(s.code)) AS service_code, g.sort_order, s.sort_order AS svc_sort
      FROM incoming inc
      JOIN crm_services s ON upper(trim(s.code)) = inc.code AND s.is_active
      LEFT JOIN crm_service_groups g ON g.id = s.group_id
     WHERE lower(inc.raw) !~ '^(scope:|phase:|item:)'
   )
   SELECT service_code FROM (
     SELECT * FROM via_item
     UNION
     SELECT * FROM via_phase
     UNION
     SELECT * FROM via_group
     UNION
     SELECT * FROM direct
   ) merged
   ORDER BY sort_order NULLS LAST, svc_sort NULLS LAST, service_code`;