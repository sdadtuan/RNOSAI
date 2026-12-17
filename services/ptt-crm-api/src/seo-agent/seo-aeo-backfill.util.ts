import {
  MirrorSql,
  mirrorCwvSnapshot,
  mirrorFingerprint,
  mirrorGscDay,
  mirrorTechnicalIssue,
  toCustomerInt,
} from './seo-aeo-mirror.util';

/**
 * One-off copy of the SEO Agent data that already exists into seo_aeo, with the same mapping as the live mirror.
 * Idempotent: cwv rows are keyed by (customer_id, url, checked_at), GSC days by the table's UNIQUE key,
 * technical issues by (customer_id, fingerprint).
 *
 * apply = false only runs SELECT statements and reports what an apply would write.
 */

export interface BackfillPart {
  candidates: number;
  /** Rows an apply would insert. */
  wouldInsert: number;
  /** GSC days that already exist and would only be refreshed. */
  wouldUpdate: number;
  /** Rows actually written (apply only). */
  written: number;
}

export interface BackfillReport {
  apply: boolean;
  fingerprintColumn: boolean;
  cwv: BackfillPart;
  gsc: BackfillPart;
  technicalIssues: BackfillPart;
}

function emptyPart(): BackfillPart {
  return { candidates: 0, wouldInsert: 0, wouldUpdate: 0, written: 0 };
}

export async function runSeoAeoBackfill(client: MirrorSql, options: { apply: boolean }): Promise<BackfillReport> {
  const { apply } = options;
  const column = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'seo_aeo' AND table_name = 'seo_technical_issues' AND column_name = 'fingerprint'`,
  );
  const fingerprintColumn = column.rows.length > 0;
  if (apply && !fingerprintColumn) {
    throw new Error('seo_aeo.seo_technical_issues.fingerprint is missing. Apply deploy/sql/seo_aeo_agent_mirror.sql first.');
  }
  const report: BackfillReport = { apply, fingerprintColumn, cwv: emptyPart(), gsc: emptyPart(), technicalIssues: emptyPart() };

  const metrics = await client.query(
    `SELECT s.customer_id, m.url, m.perf_score, m.lcp_ms, m.inp_ms, m.cls, m.measured_at
       FROM seo_agent_page_metrics m
       JOIN seo_agent_sites s ON s.id = m.site_id
      WHERE s.customer_id IS NOT NULL AND m.strategy = 'mobile'
      ORDER BY m.measured_at`,
  );
  for (const row of metrics.rows) {
    const customerId = toCustomerInt(row.customer_id);
    if (customerId == null) continue;
    report.cwv.candidates += 1;
    const measuredAt = new Date(row.measured_at as string | Date).toISOString();
    const exists = await client.query(
      `SELECT 1 FROM seo_aeo.seo_cwv_snapshots WHERE customer_id = $1::int AND url = $2 AND checked_at = $3::timestamptz`,
      [customerId, row.url, measuredAt],
    );
    if (exists.rows.length === 0) report.cwv.wouldInsert += 1;
    if (apply) {
      report.cwv.written += await mirrorCwvSnapshot(client, customerId, {
        url: String(row.url),
        perfScore: row.perf_score,
        lcpMs: row.lcp_ms,
        inpMs: row.inp_ms,
        cls: row.cls,
        measuredAt,
      });
    }
  }

  const days = await client.query(
    `SELECT s.customer_id, d.day::text AS day, d.clicks, d.impressions, d.ctr, d.position
       FROM seo_agent_gsc_daily d
       JOIN seo_agent_sites s ON s.id = d.site_id
      WHERE s.customer_id IS NOT NULL
      ORDER BY d.day`,
  );
  for (const row of days.rows) {
    const customerId = toCustomerInt(row.customer_id);
    if (customerId == null) continue;
    report.gsc.candidates += 1;
    const exists = await client.query(
      `SELECT 1 FROM seo_aeo.seo_gsc_daily_stats WHERE customer_id = $1::int AND stat_date = $2::date AND query = '' AND page = ''`,
      [customerId, String(row.day).slice(0, 10)],
    );
    if (exists.rows.length === 0) report.gsc.wouldInsert += 1;
    else report.gsc.wouldUpdate += 1;
    if (apply) {
      report.gsc.written += await mirrorGscDay(client, customerId, {
        day: String(row.day),
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: row.ctr,
        position: row.position,
      });
    }
  }

  const issues = await client.query(
    `SELECT s.customer_id, i.site_id, i.url, i.code, i.severity, i.message, i.suggestion, i.status, i.created_at
       FROM seo_agent_issues i
       JOIN seo_agent_sites s ON s.id = i.site_id
      WHERE s.customer_id IS NOT NULL AND i.category = 'technical'
      ORDER BY i.created_at`,
  );
  for (const row of issues.rows) {
    const customerId = toCustomerInt(row.customer_id);
    if (customerId == null || !row.code || !row.message) continue;
    report.technicalIssues.candidates += 1;
    const url = row.url == null ? null : String(row.url);
    if (fingerprintColumn) {
      const exists = await client.query(
        `SELECT 1 FROM seo_aeo.seo_technical_issues WHERE customer_id = $1::int AND fingerprint = $2`,
        [customerId, mirrorFingerprint(String(row.site_id), String(row.code), url)],
      );
      if (exists.rows.length === 0) report.technicalIssues.wouldInsert += 1;
    } else {
      report.technicalIssues.wouldInsert += 1;
    }
    if (apply) {
      report.technicalIssues.written += await mirrorTechnicalIssue(client, customerId, String(row.site_id), {
        url,
        code: String(row.code),
        severity: String(row.severity),
        message: String(row.message),
        suggestion: row.suggestion == null ? null : String(row.suggestion),
        status: String(row.status),
        discoveredAt: row.created_at as string | Date | null,
      });
    }
  }
  return report;
}

export function formatBackfillReport(report: BackfillReport): string {
  const line = (name: string, part: BackfillPart): string =>
    `${name}: candidates=${part.candidates} would_insert=${part.wouldInsert} would_update=${part.wouldUpdate} written=${part.written}`;
  return [
    `mode=${report.apply ? 'APPLY' : 'DRY-RUN (no writes)'} fingerprint_column=${report.fingerprintColumn ? 'present' : 'MISSING'}`,
    line('seo_cwv_snapshots (mobile page_metrics)', report.cwv),
    line('seo_gsc_daily_stats (gsc_daily, query=page=empty)', report.gsc),
    line('seo_technical_issues (issues category=technical)', report.technicalIssues),
  ].join('\n');
}
