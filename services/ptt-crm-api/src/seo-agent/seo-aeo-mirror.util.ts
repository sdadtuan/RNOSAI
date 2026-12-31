import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import { cwvRating } from '../seo-technical/seo-cwv.util';
import type { PersistIssue, SeoPersist } from './seo-persist';
import { roundMs, toDecimalOrNull, toIntOrZero } from './seo-number.util';

/**
 * Copies SEO Agent results (public.seo_agent_*) into the seo_aeo tables that /seo/technical and /seo/reports read.
 *
 *   page_metrics (mobile, and desktop when that row exists) -> seo_aeo.seo_cwv_snapshots
 *   gsc daily                  -> seo_aeo.seo_gsc_daily_stats, query = '' and page = '' (one total row per day)
 *   technical issues           -> seo_aeo.seo_technical_issues, de-duplicated by fingerprint
 *
 * gsc queries are NOT mirrored: seo_gsc_daily_stats is keyed by a single day, the agent stores 7-day windows.
 *
 * WARNING (double counting): the dashboards SUM(clicks) over seo_gsc_daily_stats. If the legacy Python connector
 * (ptt_seo/connectors/gsc_sync.py) is ever switched on to write per-query rows into the same table, turn the GSC
 * mirror off first (stop calling mirrorGscDaily), or the totals will count every click twice.
 */

export interface MirrorSql {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

const SCHEMA = 'seo_aeo';
const SAVEPOINT = 'seo_aeo_mirror';
const MAX_PG_INT = 2147483647;
const logger = new Logger('SeoAeoMirror');

/** seo_technical_issues.severity accepts critical | high | medium | low. The agent also emits 'info', mapped to the lowest value. */
export const INFO_SEVERITY_TARGET = 'low';

export interface MirrorCwvRow {
  url: string;
  perfScore: unknown;
  lcpMs: unknown;
  inpMs: unknown;
  cls: unknown;
  measuredAt: string | Date;
  device?: string;
  fieldLcp?: unknown;
  fieldInp?: unknown;
  fieldCls?: unknown;
  fieldAvailable?: boolean;
}

export interface MirrorGscDay {
  day: string;
  clicks: unknown;
  impressions: unknown;
  ctr: unknown;
  position: unknown;
}

export interface MirrorIssue {
  url: string | null;
  code: string;
  severity: string;
  message: string;
  suggestion: string | null;
  status: string;
  discoveredAt: string | Date | null;
}

export function toCustomerInt(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= MAX_PG_INT ? number : null;
}

/** open -> detected, fixed/resolved -> fixed, closed/dismissed -> closed, anything else -> detected. */
export function mapIssueStatus(status: unknown): string {
  const value = String(status ?? '').trim().toLowerCase();
  if (value === 'fixed' || value === 'resolved') return 'fixed';
  if (value === 'closed' || value === 'dismissed') return 'closed';
  return 'detected';
}

/** critical/high/medium/low pass through, info -> INFO_SEVERITY_TARGET, unknown -> low. */
export function mapIssueSeverity(severity: unknown): string {
  const value = String(severity ?? '').trim().toLowerCase();
  if (value === 'critical' || value === 'high' || value === 'medium' || value === 'low') return value;
  return INFO_SEVERITY_TARGET;
}

/** Stable per site, so two sites of one customer never collide on (customer_id, fingerprint). */
export function mirrorFingerprint(siteId: string, code: string, url: string | null): string {
  return `agent:${createHash('md5').update(`${siteId}|${code}|${url ?? ''}`).digest('hex')}`;
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** One PageSpeed measurement. A row with the same (customer_id, url, device, checked_at) is never inserted twice. */
export async function mirrorCwvSnapshot(client: MirrorSql, customerId: number, row: MirrorCwvRow): Promise<number> {
  const lcp = roundMs(row.lcpMs);
  const inp = roundMs(row.inpMs);
  const cls = toDecimalOrNull(row.cls, 4);
  const score = toDecimalOrNull(row.perfScore, 1);
  const device = row.device === 'desktop' ? 'desktop' : 'mobile';
  const checkedAt = new Date(row.measuredAt).toISOString();
  const rating = cwvRating(lcp, cls, inp);
  await client.query('SAVEPOINT seo_cwv_device');
  try {
    const result = await client.query(
      `INSERT INTO ${SCHEMA}.seo_cwv_snapshots
         (customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, source, checked_at, device, field_lcp_ms, field_inp_ms, field_cls, field_available)
       SELECT $1::int, $2, $3::real, $4::real, $5::real, $6::real, $7, 'pagespeed', $8::timestamptz, $9, $10::real, $11::real, $12::real, $13
        WHERE NOT EXISTS (
          SELECT 1 FROM ${SCHEMA}.seo_cwv_snapshots
           WHERE customer_id = $1::int AND url = $2 AND checked_at = $8::timestamptz AND COALESCE(device, 'mobile') = $9
        )`,
      [
        customerId, row.url, lcp, cls, inp, score, rating, checkedAt, device,
        roundMs(row.fieldLcp), roundMs(row.fieldInp), toDecimalOrNull(row.fieldCls, 4), row.fieldAvailable === true,
      ],
    );
    await client.query('RELEASE SAVEPOINT seo_cwv_device');
    return result.rowCount ?? 0;
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    await client.query('ROLLBACK TO SAVEPOINT seo_cwv_device');
    await client.query('RELEASE SAVEPOINT seo_cwv_device');
    if (code !== '42703') throw err;
    // Column not migrated yet. Keep the previous mobile-only insert so an unmigrated database still mirrors.
    if (device !== 'mobile') return 0;
    const result = await client.query(
      `INSERT INTO ${SCHEMA}.seo_cwv_snapshots
         (customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, source, checked_at)
       SELECT $1::int, $2, $3::real, $4::real, $5::real, $6::real, $7, 'pagespeed', $8::timestamptz
        WHERE NOT EXISTS (
          SELECT 1 FROM ${SCHEMA}.seo_cwv_snapshots
           WHERE customer_id = $1::int AND url = $2 AND checked_at = $8::timestamptz
        )`,
      [customerId, row.url, lcp, cls, inp, score, rating, checkedAt],
    );
    return result.rowCount ?? 0;
  }
}

/** One total row per day. Re-running only refreshes the numbers (UPSERT on the table's UNIQUE key). */
export async function mirrorGscDay(client: MirrorSql, customerId: number, day: MirrorGscDay): Promise<number> {
  const result = await client.query(
    `INSERT INTO ${SCHEMA}.seo_gsc_daily_stats
       (customer_id, stat_date, query, page, clicks, impressions, ctr, position)
     VALUES ($1::int, $2::date, '', '', $3, $4, $5::real, $6::real)
     ON CONFLICT (customer_id, stat_date, query, page) DO UPDATE
       SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, ctr = EXCLUDED.ctr, position = EXCLUDED.position`,
    [customerId, String(day.day).slice(0, 10), toIntOrZero(day.clicks), toIntOrZero(day.impressions), numberOrNull(day.ctr), numberOrNull(day.position)],
  );
  return result.rowCount ?? 0;
}

/** Inserts a technical issue once per (customer_id, fingerprint). Recrawl refreshes last check and reopens a previously resolved row if the issue returned. */
export async function mirrorTechnicalIssue(client: MirrorSql, customerId: number, siteId: string, issue: MirrorIssue): Promise<number> {
  const result = await client.query(
    `INSERT INTO ${SCHEMA}.seo_technical_issues
       (customer_id, url, issue_type, severity, status, description, impact_notes, discovered_at, fingerprint)
     VALUES ($1::int, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, NOW()), $9)
     ON CONFLICT (customer_id, fingerprint) WHERE fingerprint IS NOT NULL DO UPDATE
       SET description = EXCLUDED.description,
           impact_notes = EXCLUDED.impact_notes,
           severity = EXCLUDED.severity,
           status = CASE WHEN ${SCHEMA}.seo_technical_issues.status IN ('closed', 'verified', 'resolved') THEN 'open' ELSE ${SCHEMA}.seo_technical_issues.status END`,
    [
      customerId,
      issue.url ?? '',
      issue.code,
      mapIssueSeverity(issue.severity),
      mapIssueStatus(issue.status),
      issue.message,
      issue.suggestion ?? '',
      issue.discoveredAt == null ? null : new Date(issue.discoveredAt).toISOString(),
      mirrorFingerprint(siteId, issue.code, issue.url),
    ],
  );
  return result.rowCount ?? 0;
}

/**
 * Runs fn inside its own SAVEPOINT. A failure rolls back only the mirror writes and is logged as a warning
 * (kind and Postgres code only, never row data). The caller's transaction stays usable and commits.
 * If the rollback itself fails the connection is broken, so that error is rethrown.
 */
export async function withMirrorSavepoint(client: MirrorSql, kind: string, fn: () => Promise<void>): Promise<boolean> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  try {
    await fn();
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return true;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'none';
    logger.warn(`seo_aeo mirror skipped kind=${kind} pg_code=${code}`);
    try {
      await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    } catch {
      // The savepoint is already gone with the rollback. Nothing else to clean up.
    }
    return false;
  }
}

/** Issues the mirror should copy: category 'technical' only. A crawl audit is technical unless an issue says otherwise. */
export function technicalIssuesOf(payload: SeoPersist): PersistIssue[] {
  if (payload.kind === 'crawl') return payload.issues.filter((issue) => (issue.category || 'technical') === 'technical');
  if (payload.kind === 'onpage' || payload.kind === 'geo_onsite') return payload.issues.filter((issue) => issue.category === 'technical');
  return [];
}

/** Crawl fingerprints that still belong to this site, including non-technical groups. */
export function crawlIssueFingerprints(siteId: string, payload: SeoPersist): string[] {
  if (payload.kind !== 'crawl') return [];
  return payload.issues
    .filter((issue) => issue.code)
    .map((issue) => mirrorFingerprint(siteId, issue.code, issue.url));
}

export function normalizeSiteHost(domain: unknown): string {
  const raw = String(domain ?? '').trim().toLowerCase();
  if (!raw) return '';
  try {
    const withProto = raw.includes('://') ? raw : `https://${raw}`;
    return new URL(withProto).hostname.replace(/^www\./, '');
  } catch {
    return raw.replace(/^https?:\/\//, '').split('/')[0]?.replace(/^www\./, '') ?? '';
  }
}

export function issueUrlHost(url: unknown): string {
  return normalizeSiteHost(url);
}

const ISSUE_HOST_SQL = `lower(regexp_replace(split_part(regexp_replace(COALESCE(url, ''), '^https?://', '', 'i'), '/', 1), '^www\\.', '', 'i'))`;

function wantsMirror(payload: SeoPersist): boolean {
  if (payload.kind === 'page_metrics') return payload.rows.some((row) => row.strategy === 'mobile' || row.strategy === 'desktop' || !row.strategy);
  if (payload.kind === 'gsc') return payload.daily.length > 0;
  if (payload.kind === 'crawl') return true;
  return technicalIssuesOf(payload).length > 0;
}

/** Same transaction as the agent write. Returns false when nothing was mirrored (no customer, no rows, or a mirror error). */
export async function mirrorPayloadToSeoAeo(client: MirrorSql, siteId: string, payload: SeoPersist): Promise<boolean> {
  if (!wantsMirror(payload)) return false;
  let mirrored = false;
  const ok = await withMirrorSavepoint(client, payload.kind, async () => {
    const site = await client.query(`SELECT customer_id FROM seo_agent_sites WHERE id = $1::uuid`, [siteId]);
    const customerId = toCustomerInt(site.rows[0]?.customer_id);
    if (customerId == null) return;
    if (payload.kind === 'page_metrics') {
      for (const row of payload.rows) {
        const strategy = row.strategy || 'mobile';
        if (strategy !== 'mobile' && strategy !== 'desktop') continue;
        const measured = await client.query(
          `SELECT measured_at FROM seo_agent_page_metrics
            WHERE site_id = $1::uuid AND url = $2 AND strategy = $3
            ORDER BY measured_at DESC LIMIT 1`,
          [siteId, row.url, strategy],
        );
        const measuredAt = measured.rows[0]?.measured_at;
        if (measuredAt == null) continue;
        await mirrorCwvSnapshot(client, customerId, {
          url: row.url,
          perfScore: row.perfScore,
          lcpMs: row.lcpMs,
          inpMs: row.inpMs,
          cls: row.cls,
          measuredAt: measuredAt as string | Date,
          device: strategy,
          fieldLcp: row.cruxLcp,
          fieldInp: row.cruxInp,
          fieldCls: row.cruxCls,
          fieldAvailable: row.cruxAvailable,
        });
        mirrored = true;
      }
    } else if (payload.kind === 'gsc') {
      for (const day of payload.daily) {
        if (!day.day) continue;
        await mirrorGscDay(client, customerId, day);
        mirrored = true;
      }
    } else {
      const seen: string[] = payload.kind === 'crawl' ? crawlIssueFingerprints(siteId, payload) : [];
      for (const issue of technicalIssuesOf(payload)) {
        if (!issue.code || !issue.message) continue;
        await mirrorTechnicalIssue(client, customerId, siteId, { ...issue, discoveredAt: null });
        if (payload.kind !== 'crawl') seen.push(mirrorFingerprint(siteId, issue.code, issue.url));
        mirrored = true;
      }
      if (payload.kind === 'crawl') {
        const siteRow = await client.query(`SELECT domain FROM seo_agent_sites WHERE id = $1::uuid`, [siteId]);
        const domain = normalizeSiteHost(siteRow.rows[0]?.domain);
        if (domain) {
          await client.query(
            `UPDATE ${SCHEMA}.seo_technical_issues
                SET status = 'resolved', resolved_at = NOW(), last_checked_at = NOW()
              WHERE customer_id = $1
                AND status NOT IN ('closed', 'verified', 'resolved')
                AND fingerprint IS NOT NULL
                AND ($2::text[] IS NULL OR NOT (fingerprint = ANY($2::text[])))
                AND ${ISSUE_HOST_SQL} = $3`,
            [customerId, seen.length ? seen : null, domain],
          ).catch(async () => {
            await client.query(
              `UPDATE ${SCHEMA}.seo_technical_issues
                  SET status = 'resolved', resolved_at = NOW()
                WHERE customer_id = $1
                  AND status NOT IN ('closed', 'verified', 'resolved')
                  AND fingerprint IS NOT NULL
                  AND ($2::text[] IS NULL OR NOT (fingerprint = ANY($2::text[])))
                  AND ${ISSUE_HOST_SQL} = $3`,
              [customerId, seen.length ? seen : null, domain],
            ).catch(() => undefined);
          });
          mirrored = true;
        }
      }
    }
  });
  return ok && mirrored;
}
