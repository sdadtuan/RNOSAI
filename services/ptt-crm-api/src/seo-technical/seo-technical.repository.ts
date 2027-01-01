import { BadRequestException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { OPEN_CRITICAL_SQL } from '../seo-common/seo-open-critical';
import { translateCwvError } from './seo-cwv-errors';
import { effectivePageSpeed } from './seo-cwv.util';
import { seoPsiDesktopEnabled } from '../seo-agent/seo-report-flags';
import { ISSUE_SEVERITIES, SEO_TECH_SCHEMA } from './seo-technical.constants';
import {
  SeoCwvCaptureResult,
  SeoCwvSnapshotRow,
  SeoCwvSummary,
  SeoSeverityMatrix,
  SeoTechnicalIssueRow,
} from './seo-technical.types';

const SCHEMA = SEO_TECH_SCHEMA;

function tsUtc(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

@Injectable()
export class SeoTechnicalRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private mapIssue(row: Record<string, unknown>): SeoTechnicalIssueRow {
    return {
      id: Number(row.id),
      customer_id: Number(row.customer_id),
      page_id: row.page_id != null ? Number(row.page_id) : null,
      url: String(row.url ?? ''),
      issue_type: String(row.issue_type ?? ''),
      severity: String(row.severity ?? 'medium'),
      status: String(row.status ?? 'detected'),
      description: String(row.description ?? ''),
      impact_notes: String(row.impact_notes ?? ''),
      assignee_id: row.assignee_id != null ? Number(row.assignee_id) : null,
      discovered_at: row.discovered_at != null ? String(row.discovered_at) : null,
      last_checked_at: row.last_checked_at != null ? String(row.last_checked_at) : (row.discovered_at != null ? String(row.discovered_at) : null),
      resolved_at: row.resolved_at != null ? String(row.resolved_at) : null,
      crm_task_id: row.crm_task_id != null ? Number(row.crm_task_id) : null,
      lifecycle_id: row.lifecycle_id != null ? Number(row.lifecycle_id) : null,
    };
  }

  async listIssues(
    customerId: number,
    params?: { severity?: string; status?: string; limit?: number },
  ): Promise<SeoTechnicalIssueRow[]> {
    const limit = Math.min(params?.limit ?? 500, 1000);
    const values: unknown[] = [customerId];
    let sql = `SELECT * FROM ${SCHEMA}.seo_technical_issues WHERE customer_id = $1`;
    if (params?.severity) {
      values.push(params.severity);
      sql += ` AND severity = $${values.length}`;
    }
    if (params?.status === 'open') {
      sql += ` AND status NOT IN ('closed', 'verified')`;
    } else if (params?.status) {
      values.push(params.status);
      sql += ` AND status = $${values.length}`;
    } else {
      sql += ` AND status NOT IN ('closed', 'verified')`;
    }
    sql += ` ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, id DESC LIMIT $${values.length + 1}`;
    values.push(limit);
    const result = await this.db.query(sql, values);
    return result.rows.map((r) => this.mapIssue(r));
  }

  async severityMatrix(customerId: number): Promise<SeoSeverityMatrix> {
    const result = await this.db.query<{ severity: string; c: string }>(
      `SELECT severity, COUNT(*) AS c FROM ${SCHEMA}.seo_technical_issues
       WHERE customer_id = $1 AND status NOT IN ('closed', 'verified')
       GROUP BY severity`,
      [customerId],
    );
    const out: SeoSeverityMatrix = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const row of result.rows) {
      const key = row.severity as keyof SeoSeverityMatrix;
      if (ISSUE_SEVERITIES.includes(key)) out[key] = Number(row.c);
    }
    return out;
  }

  async countOpenCritical(customerId?: number): Promise<number> {
    const values: unknown[] = [];
    let sql = `SELECT COUNT(*) AS c FROM ${SCHEMA}.seo_technical_issues
               WHERE ${OPEN_CRITICAL_SQL}`;
    if (customerId != null) {
      values.push(customerId);
      sql += ` AND customer_id = $${values.length}`;
    }
    const result = await this.db.query(sql, values);
    return Number(result.rows[0]?.c ?? 0);
  }

  async createIssue(customerId: number, payload: Record<string, unknown>): Promise<SeoTechnicalIssueRow> {
    const url = String(payload.url ?? '').trim();
    if (!url) throw new BadRequestException({ error: 'missing_url' });
    const result = await this.db.query<{ id: string }>(
      `INSERT INTO ${SCHEMA}.seo_technical_issues (
         customer_id, url, issue_type, severity, status, description, impact_notes, assignee_id, discovered_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       RETURNING id`,
      [
        customerId,
        url,
        String(payload.issue_type ?? 'unknown'),
        String(payload.severity ?? 'medium'),
        String(payload.status ?? 'detected'),
        String(payload.description ?? ''),
        String(payload.impact_notes ?? ''),
        payload.assignee_id ?? null,
      ],
    );
    const id = Number(result.rows[0].id);
    const detail = await this.getIssue(id);
    if (!detail) throw new BadRequestException({ error: 'create_failed' });
    return detail;
  }

  async getIssue(issueId: number): Promise<SeoTechnicalIssueRow | null> {
    const result = await this.db.query(`SELECT * FROM ${SCHEMA}.seo_technical_issues WHERE id = $1`, [issueId]);
    const row = result.rows[0];
    return row ? this.mapIssue(row) : null;
  }

  async updateIssue(issueId: number, payload: Record<string, unknown>): Promise<SeoTechnicalIssueRow> {
    const existing = await this.getIssue(issueId);
    if (!existing) throw new NotFoundException({ error: 'issue_not_found' });
    const status = String(payload.status ?? existing.status);
    let resolvedAt = existing.resolved_at;
    if (['fixed', 'verified', 'closed'].includes(status) && !resolvedAt) {
      resolvedAt = tsUtc();
    }
    await this.db.query(
      `UPDATE ${SCHEMA}.seo_technical_issues SET
         status = $2, severity = $3, assignee_id = $4, description = $5, impact_notes = $6, resolved_at = $7
       WHERE id = $1`,
      [
        issueId,
        status,
        String(payload.severity ?? existing.severity),
        payload.assignee_id !== undefined ? payload.assignee_id : existing.assignee_id,
        String(payload.description ?? existing.description),
        String(payload.impact_notes ?? existing.impact_notes),
        resolvedAt,
      ],
    );
    const detail = await this.getIssue(issueId);
    if (!detail) throw new NotFoundException({ error: 'issue_not_found' });
    return detail;
  }

  async importCrawlCsv(customerId: number, csvText: string): Promise<number> {
    const lines = csvText.trim().split(/\r?\n/);
    if (lines.length < 2) return 0;
    const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
    const idx = (name: string, alt?: string) => {
      const i = headers.indexOf(name);
      if (i >= 0) return i;
      return alt ? headers.indexOf(alt) : -1;
    };
    const urlI = idx('url');
    const typeI = idx('issue_type', 'type');
    const sevI = idx('severity');
    const descI = idx('description', 'message');
    let count = 0;
    for (const line of lines.slice(1)) {
      if (!line.trim()) continue;
      const cols = line.split(',');
      const url = (cols[urlI] ?? '').trim();
      if (!url) continue;
      await this.createIssue(customerId, {
        url,
        issue_type: typeI >= 0 ? cols[typeI] : 'crawl',
        severity: sevI >= 0 ? cols[sevI] : 'medium',
        description: descI >= 0 ? cols[descI] : '',
      });
      count += 1;
    }
    return count;
  }

  private async urlsForCustomer(customerId: number, limit = 3): Promise<string[]> {
    const pages = await this.db.query<{ url: string }>(
      `SELECT url FROM ${SCHEMA}.seo_pages
       WHERE customer_id = $1 AND url != ''
       ORDER BY COALESCE(last_crawled_at, created_at) DESC NULLS LAST, id DESC
       LIMIT $2`,
      [customerId, limit],
    );
    const urls = pages.rows.map((r) => r.url).filter(Boolean);
    if (urls.length) return urls;
    const sites = await this.db.query<{ domain: string }>(
      `SELECT domain FROM seo_agent_sites
       WHERE customer_id = $1 AND COALESCE(domain, '') <> ''
       ORDER BY domain ASC`,
      [customerId],
    );
    const siteDomains = sites.rows.map((row) => String(row.domain ?? '')).filter(Boolean);
    if (siteDomains.length) {
      return siteDomains.slice(0, limit).map((d) => {
        let url = d.trim();
        if (!url.startsWith('http')) url = `https://${url}`;
        return `${url.replace(/\/$/, '')}/`;
      });
    }
    const settings = await this.db.query<{ domains_json: unknown }>(
      `SELECT domains_json FROM ${SCHEMA}.seo_client_settings WHERE customer_id = $1`,
      [customerId],
    );
    const domainsRaw = settings.rows[0]?.domains_json;
    let domains: string[] = [];
    if (Array.isArray(domainsRaw)) domains = domainsRaw.map(String);
    else if (domainsRaw) {
      try {
        const parsed = JSON.parse(String(domainsRaw));
        if (Array.isArray(parsed)) domains = parsed.map(String);
      } catch {
        domains = [];
      }
    }
    return domains.slice(0, limit).map((d) => {
      let url = d.trim();
      if (!url.startsWith('http')) url = `https://${url}`;
      return `${url.replace(/\/$/, '')}/`;
    });
  }

  private async hasCwvDeviceColumn(): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'seo_cwv_snapshots' AND column_name = 'device'`,
      [SCHEMA],
    );
    return result.rows.length > 0;
  }

  async listCwvSnapshots(customerId: number, limit = 20): Promise<SeoCwvSnapshotRow[]> {
    const deviceReady = await this.hasCwvDeviceColumn();
    const mobileOnly = deviceReady && !seoPsiDesktopEnabled();
    const result = await this.db.query(
      deviceReady
        ? `SELECT * FROM ${SCHEMA}.seo_cwv_snapshots
            WHERE customer_id = $1 ${mobileOnly ? `AND COALESCE(device, 'mobile') = 'mobile'` : ''}
            ORDER BY checked_at DESC NULLS LAST, id DESC LIMIT $2`
        : `SELECT * FROM ${SCHEMA}.seo_cwv_snapshots WHERE customer_id = $1
           ORDER BY checked_at DESC NULLS LAST, id DESC LIMIT $2`,
      [customerId, limit],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      customer_id: Number(row.customer_id),
      url: String(row.url ?? ''),
      lcp_ms: row.lcp_ms != null ? Number(row.lcp_ms) : null,
      cls: row.cls != null ? Number(row.cls) : null,
      inp_ms: row.inp_ms != null ? Number(row.inp_ms) : null,
      performance_score: row.performance_score != null ? Number(row.performance_score) : null,
      cwv_rating: String(row.cwv_rating ?? 'unknown'),
      source: String(row.source ?? ''),
      checked_at: row.checked_at != null ? String(row.checked_at) : null,
      device: row.device == null ? 'mobile' : String(row.device),
      field_lcp_ms: row.field_lcp_ms != null ? Number(row.field_lcp_ms) : null,
      field_inp_ms: row.field_inp_ms != null ? Number(row.field_inp_ms) : null,
      field_cls: row.field_cls != null ? Number(row.field_cls) : null,
      field_available: row.field_available === true,
    }));
  }

  async cwvSummary(customerId: number, days = 30, device = 'mobile'): Promise<SeoCwvSummary> {
    const deviceReady = await this.hasCwvDeviceColumn();
    const deviceFilter = deviceReady ? `AND COALESCE(device, 'mobile') = $3` : '';
    const values: unknown[] = deviceReady ? [customerId, String(days), device] : [customerId, String(days)];
    const fieldSelect = deviceReady
      ? `AVG(field_lcp_ms) AS avg_field_lcp_ms, AVG(field_cls) AS avg_field_cls, AVG(field_inp_ms) AS avg_field_inp_ms,`
      : '';
    const result = await this.db.query(
      `SELECT
         COUNT(*) AS snapshot_count,
         COUNT(DISTINCT url) AS url_count,
         AVG(lcp_ms) AS avg_lcp_ms,
         AVG(cls) AS avg_cls,
         AVG(inp_ms) AS avg_inp_ms,
         AVG(performance_score) AS avg_performance_score,
         ${fieldSelect}
         SUM(CASE WHEN cwv_rating = 'pass' THEN 1 ELSE 0 END) AS pass_count,
         SUM(CASE WHEN cwv_rating = 'incomplete' OR inp_ms IS NULL THEN 1 ELSE 0 END) AS incomplete_count,
         SUM(CASE WHEN cwv_rating = 'pass' THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*) FILTER (WHERE cwv_rating <> 'incomplete' AND inp_ms IS NOT NULL), 0) AS pass_rate_pct,
         MAX(checked_at) AS checked_at,
         MAX(source) AS source
       FROM ${SCHEMA}.seo_cwv_snapshots
       WHERE customer_id = $1 AND checked_at >= NOW() - ($2 || ' days')::interval ${deviceFilter}`,
      values,
    );
    const row = result.rows[0] ?? {};
    const snapshotCount = Number(row.snapshot_count ?? 0);
    const incomplete = Number(row.incomplete_count ?? 0);
    const passCount = Number(row.pass_count ?? 0);
    const measured = Math.max(0, snapshotCount - incomplete);
    return {
      pass_rate_pct: measured ? Math.round(Number(row.pass_rate_pct ?? 0) * 10) / 10 : null,
      avg_lcp_ms: row.avg_lcp_ms != null ? Math.round(Number(row.avg_lcp_ms)) : null,
      avg_cls: row.avg_cls != null ? Math.round(Number(row.avg_cls) * 1000) / 1000 : null,
      avg_inp_ms: row.avg_inp_ms != null ? Math.round(Number(row.avg_inp_ms)) : null,
      avg_performance_score:
        row.avg_performance_score != null ? Math.round(Number(row.avg_performance_score) * 10) / 10 : null,
      snapshot_count: snapshotCount,
      pass_count: passCount,
      incomplete_count: incomplete,
      url_count: Number(row.url_count ?? 0),
      device,
      source: String(row.source ?? 'pagespeed'),
      avg_field_lcp_ms: row.avg_field_lcp_ms != null ? Math.round(Number(row.avg_field_lcp_ms)) : null,
      avg_field_cls: row.avg_field_cls != null ? Math.round(Number(row.avg_field_cls) * 1000) / 1000 : null,
      avg_field_inp_ms: row.avg_field_inp_ms != null ? Math.round(Number(row.avg_field_inp_ms)) : null,
      checked_at: row.checked_at != null ? String(row.checked_at) : null,
      formula: measured
        ? `Tỷ lệ đạt = ${passCount}/${measured} snapshot đủ LCP+INP+CLS. Snapshot thiếu INP = incomplete, không tính đạt.`
        : 'N/A – chưa đủ INP để tính tỷ lệ đạt',
    };
  }

  async captureCwv(customerId: number, limit = 3): Promise<SeoCwvCaptureResult> {
    const urls = await this.urlsForCustomer(customerId, limit);
    if (!urls.length) {
      return { customer_id: customerId, captured: 0, snapshots: [], errors: [], skipped: true, reason: 'no_urls' };
    }
    const snapshots: SeoCwvCaptureResult['snapshots'] = [];
    const errors: string[] = [];
    const strategies = seoPsiDesktopEnabled() ? ['mobile', 'desktop'] : ['mobile'];
    const deviceReady = await this.hasCwvDeviceColumn();
    for (const url of urls) {
      for (const strategy of strategies) {
        try {
          const metrics = await effectivePageSpeed(url, strategy);
          const ins = deviceReady
            ? await this.db.query<{ id: string }>(
              `INSERT INTO ${SCHEMA}.seo_cwv_snapshots (
                 customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, source, checked_at, device
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9) RETURNING id`,
              [
                customerId,
                String(metrics.url ?? url),
                metrics.lcp_ms ?? null,
                metrics.cls ?? null,
                metrics.inp_ms ?? null,
                metrics.performance_score ?? null,
                String(metrics.cwv_rating ?? 'unknown'),
                String(metrics.source ?? 'pagespeed'),
                strategy,
              ],
            )
            : await this.db.query<{ id: string }>(
              `INSERT INTO ${SCHEMA}.seo_cwv_snapshots (
                 customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, source, checked_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW()) RETURNING id`,
              [
                customerId,
                String(metrics.url ?? url),
                metrics.lcp_ms ?? null,
                metrics.cls ?? null,
                metrics.inp_ms ?? null,
                metrics.performance_score ?? null,
                String(metrics.cwv_rating ?? 'unknown'),
                String(metrics.source ?? 'pagespeed'),
              ],
            );
          snapshots.push({
            snapshot_id: Number(ins.rows[0].id),
            url,
            cwv_rating: String(metrics.cwv_rating ?? 'unknown'),
          });
        } catch (err) {
          const raw = err instanceof Error ? err.message : String(err);
          errors.push(`${url} ${strategy}: ${translateCwvError(raw)}`);
        }
      }
    }
    return { customer_id: customerId, captured: snapshots.length, snapshots, errors };
  }

  async httpsSummary(customerId: number): Promise<{ pages: number | null; https_pages: number | null; checked_at: string | null; reason: string | null }> {
    try {
      const result = await this.db.query(
        `SELECT COUNT(*)::int AS pages,
                COUNT(*) FILTER (WHERE s.https IS TRUE)::int AS https_pages,
                MAX(s.fetched_at) AS checked_at
           FROM seo_agent_page_content_stats s
           JOIN seo_agent_sites site ON site.id = s.site_id
          WHERE site.customer_id = $1`,
        [String(customerId)],
      );
      const pages = Number(result.rows[0]?.pages ?? 0);
      if (!pages) return { pages: null, https_pages: null, checked_at: null, reason: 'chưa crawl WF01' };
      return {
        pages,
        https_pages: Number(result.rows[0]?.https_pages ?? 0),
        checked_at: result.rows[0]?.checked_at != null ? String(result.rows[0].checked_at) : null,
        reason: null,
      };
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      if (code === '42P01' || code === '42703') return { pages: null, https_pages: null, checked_at: null, reason: 'chưa có bảng HTTPS' };
      throw err;
    }
  }

  async getCrawlSchedule(customerId: number): Promise<import('./seo-technical.types').SeoCrawlScheduleRow | null> {
    const result = await this.db.query(
      `SELECT * FROM ${SCHEMA}.seo_crawl_schedules WHERE customer_id = $1`,
      [customerId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      customer_id: Number(row.customer_id),
      frequency_days: Number(row.frequency_days ?? 30),
      webhook_secret: String(row.webhook_secret ?? ''),
      last_ingest_at: row.last_ingest_at != null ? String(row.last_ingest_at) : null,
      active: Boolean(row.active),
      updated_at: row.updated_at != null ? String(row.updated_at) : null,
      ingest_url: `/api/v1/seo/internal/crawl-ingest/${customerId}`,
    };
  }

  async upsertCrawlSchedule(
    customerId: number,
    payload: Record<string, unknown>,
  ): Promise<import('./seo-technical.types').SeoCrawlScheduleRow> {
    const existing = await this.getCrawlSchedule(customerId);
    let secret = String(payload.webhook_secret ?? '').trim();
    if (!secret && existing) secret = existing.webhook_secret;
    if (!secret) secret = randomBytes(18).toString('base64url');
    const freq = Math.max(7, Number.parseInt(String(payload.frequency_days ?? 30), 10) || 30);
    const active = payload.active !== false;
    await this.db.query(
      `INSERT INTO ${SCHEMA}.seo_crawl_schedules
         (customer_id, frequency_days, webhook_secret, last_ingest_at, active, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (customer_id) DO UPDATE SET
         frequency_days = EXCLUDED.frequency_days,
         webhook_secret = EXCLUDED.webhook_secret,
         active = EXCLUDED.active,
         updated_at = NOW()`,
      [customerId, freq, secret, existing?.last_ingest_at ?? null, active],
    );
    const schedule = await this.getCrawlSchedule(customerId);
    if (!schedule) throw new Error('crawl_schedule_upsert_failed');
    return schedule;
  }

  async verifyCrawlSecret(customerId: number, secret: string): Promise<boolean> {
    const schedule = await this.getCrawlSchedule(customerId);
    if (!schedule?.active) return false;
    const expected = schedule.webhook_secret.trim();
    if (!expected || !secret.trim()) return false;
    const a = Buffer.from(secret.trim());
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    const { timingSafeEqual } = await import('node:crypto');
    return timingSafeEqual(a, b);
  }

  async recordCrawlImport(customerId: number, rowsImported: number): Promise<void> {
    await this.db.query(
      `INSERT INTO ${SCHEMA}.seo_crawl_import_log (customer_id, rows_imported, imported_at)
       VALUES ($1, $2, NOW())`,
      [customerId, Math.max(0, rowsImported)],
    );
    await this.db.query(
      `UPDATE ${SCHEMA}.seo_crawl_schedules SET last_ingest_at = NOW(), updated_at = NOW()
       WHERE customer_id = $1`,
      [customerId],
    );
  }

  async ingestCrawlPayload(
    customerId: number,
    payload: { csv?: string; rows?: Array<Record<string, unknown>> },
  ): Promise<{ ok: boolean; rows_imported: number; customer_id: number }> {
    let count = 0;
    if (payload.csv) {
      count = await this.importCrawlCsv(customerId, payload.csv);
    } else if (payload.rows?.length) {
      const lines = ['url,issue_type,severity,description'];
      for (const row of payload.rows) {
        const url = String(row.url ?? '').replace(/,/g, '%2C');
        const issueType = String(row.issue_type ?? row.type ?? 'crawl').replace(/,/g, '%2C');
        const severity = String(row.severity ?? 'medium');
        const description = String(row.description ?? row.message ?? '').replace(/,/g, '%2C');
        lines.push(`${url},${issueType},${severity},${description}`);
      }
      count = await this.importCrawlCsv(customerId, lines.join('\n'));
    } else {
      throw new Error('Thiếu csv hoặc rows');
    }
    await this.recordCrawlImport(customerId, count);
    return { ok: true, rows_imported: count, customer_id: customerId };
  }
}
