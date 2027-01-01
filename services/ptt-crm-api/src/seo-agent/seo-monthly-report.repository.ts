import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import {
  ApprovalLogRow,
  AuditInfo,
  CwvRow,
  GeoRow,
  GscDay,
  GscWindow,
  IssueRow,
  MonthData,
  MonthPeriod,
  NarrativeSections,
  ProposalRow,
} from './seo-monthly-report.types';
import { GscWindowRow, aggregateGsc, pickNonOverlappingWindows, ictDate } from './seo-monthly-report.util';
import { seoPsiDesktopEnabled } from './seo-report-flags';
import { cwvFieldNote } from './seo-cwv-field';

export interface SqlQuery {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface SqlExecutor extends SqlQuery {
  /** A pg Pool has connect(). A single-connection executor (PGlite in tests) does not and is used directly. */
  connect?: () => Promise<SqlQuery & { release: () => void }>;
}

export const NARRATIVE_PROPOSAL_TYPE = 'report_narrative';

export function narrativeRef(customerId: string, month: string, version: number): string {
  return `report_narrative:${customerId}:${month}:v${version}`;
}

export function parseNarrativeVersion(ref: string | null | undefined): number | null {
  const match = /:v(\d+)$/.exec(String(ref ?? ''));
  return match ? Number(match[1]) : null;
}

export interface NarrativeItem {
  id: string;
  status: string;
  version: number;
  clientId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface CustomerSites {
  name: string | null;
  sites: Array<{ id: string; domain: string; clientId: string | null; projectId: string | null }>;
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const TECH_STATUS: Record<string, string> = {
  detected: 'Phát hiện',
  triaged: 'Đang xử lý',
  assigned: 'Đang xử lý',
  in_progress: 'Đang xử lý',
  fixed: 'Đã sửa',
  verified: 'Đã xác minh',
  closed: 'Bỏ qua',
};

const AGENT_ISSUE_STATUS: Record<string, string> = {
  open: 'Phát hiện',
  proposed: 'Phát hiện',
  fixed: 'Đã sửa',
  resolved: 'Đã sửa',
  closed: 'Bỏ qua',
  dismissed: 'Bỏ qua',
};

const ITEM_STATUS: Record<string, string> = {
  pending: 'Chờ duyệt',
  approved: 'Đã duyệt',
  rejected: 'Từ chối',
  expired: 'Hết hạn',
};

const ENGINE_LABEL: Record<string, string> = { openai: 'ChatGPT', gemini: 'Gemini', perplexity: 'Perplexity' };

const ACTION_LABEL: Record<string, string> = {
  approved: 'Đã duyệt',
  approved_partial: 'Đã duyệt',
  rejected: 'Từ chối',
  expired: 'Hết hạn',
};

/** Read queries for the monthly report, plus the report_narrative items. Only seo_agent_items and its events are ever written. */
@Injectable()
export class SeoMonthlyReportRepository implements OnModuleDestroy {
  private pool: SqlExecutor | null = null;

  constructor(private readonly config: AppConfigService) {}

  useQueryExecutor(executor: SqlExecutor): void {
    this.pool = executor;
  }

  private get db(): SqlExecutor {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 }) as unknown as SqlExecutor;
    return this.pool;
  }

  onModuleDestroy(): void {
    const pool = this.pool as Pool | null;
    if (pool && typeof pool.end === 'function') void pool.end();
    this.pool = null;
  }

  async customerSites(customerId: string): Promise<CustomerSites | null> {
    if (!/^[1-9]\d*$/.test(customerId)) return null;
    const customer = await this.db.query(`SELECT name FROM crm_customers WHERE id = $1::bigint`, [customerId]);
    if (!customer.rows[0]) return null;
    const sites = await this.db.query(
      `SELECT id::text, domain, client_id::text, project_id::text
         FROM seo_agent_sites
        WHERE customer_id = $1::bigint AND active IS TRUE
        ORDER BY domain`,
      [customerId],
    );
    const name = customer.rows[0].name;
    return {
      name: name == null || String(name).trim() === '' ? null : String(name),
      sites: sites.rows.map((row) => ({
        id: String(row.id),
        domain: String(row.domain ?? ''),
        clientId: row.client_id == null ? null : String(row.client_id),
        projectId: row.project_id == null ? null : String(row.project_id),
      })),
    };
  }

  async loadMonth(customerId: string, siteIds: string[], period: MonthPeriod): Promise<MonthData> {
    const [cwv, gscDaily, gsc, issues, technicalAudit, geoAudit, geo, proposals, approvals] = await Promise.all([
      this.cwv(customerId, period),
      this.gscDaily(customerId, period),
      this.gscQueryPage(siteIds, period),
      this.issues(customerId, siteIds, period),
      this.audit(siteIds, 'technical', period),
      this.audit(siteIds, 'geo_onsite', period),
      this.geo(siteIds, period),
      this.proposals(customerId, period),
      this.approvals(customerId, period),
    ]);
    return {
      cwv,
      gscDaily,
      gscWindows: gsc.windows,
      gscQueries: gsc.queries,
      gscPages: gsc.pages,
      issues,
      technicalAudit,
      geoAudit,
      geo,
      proposals,
      approvals,
    };
  }

  private async cwv(customerId: string, period: MonthPeriod): Promise<CwvRow[]> {
    const desktopOn = seoPsiDesktopEnabled();
    const deviceCol = await this.db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'seo_aeo' AND table_name = 'seo_cwv_snapshots' AND column_name = 'device'`,
    );
    if (!deviceCol.rows.length) {
      const result = await this.db.query(
        `SELECT DISTINCT ON (url) url, performance_score, lcp_ms, cls, inp_ms, checked_at
           FROM seo_aeo.seo_cwv_snapshots
          WHERE customer_id = $1::int AND checked_at >= $2::timestamptz AND checked_at < $3::timestamptz
          ORDER BY url, checked_at DESC`,
        [customerId, period.startsAt, period.endsAt],
      );
      return result.rows.map((row) => ({
        url: String(row.url ?? ''),
        device: 'Mobile',
        measuredAt: iso(row.checked_at) as string,
        performance: num(row.performance_score),
        lcpMs: num(row.lcp_ms),
        cls: num(row.cls),
        inpMs: num(row.inp_ms),
        ttfbMs: null,
      }));
    }
    const fieldCol = desktopOn
      ? await this.db.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'seo_aeo' AND table_name = 'seo_cwv_snapshots' AND column_name = 'field_lcp_ms'`,
      )
      : { rows: [] as Array<Record<string, unknown>> };
    const fieldReady = fieldCol.rows.length > 0;
    const result = await this.db.query(
      `SELECT DISTINCT ON (url, COALESCE(device, 'mobile'))
              url, COALESCE(device, 'mobile') AS device, performance_score, lcp_ms, cls, inp_ms, checked_at
              ${fieldReady ? ', field_lcp_ms, field_inp_ms, field_cls, field_available' : ''}
         FROM seo_aeo.seo_cwv_snapshots
        WHERE customer_id = $1::int AND checked_at >= $2::timestamptz AND checked_at < $3::timestamptz
          AND ($4::boolean OR COALESCE(device, 'mobile') = 'mobile')
        ORDER BY url, COALESCE(device, 'mobile'), checked_at DESC`,
      [customerId, period.startsAt, period.endsAt, desktopOn],
    );
    return result.rows.map((row) => {
      const fieldAvailable = fieldReady && row.field_available === true;
      const fieldLcpMs = fieldReady ? num(row.field_lcp_ms) : null;
      const fieldInpMs = fieldReady ? num(row.field_inp_ms) : null;
      const fieldCls = fieldReady ? num(row.field_cls) : null;
      return {
        url: String(row.url ?? ''),
        device: String(row.device ?? 'mobile') === 'desktop' ? 'Desktop' : 'Mobile',
        measuredAt: iso(row.checked_at) as string,
        performance: num(row.performance_score),
        lcpMs: num(row.lcp_ms),
        cls: num(row.cls),
        inpMs: num(row.inp_ms),
        ttfbMs: null,
        ...(desktopOn ? {
          fieldLcpMs,
          fieldInpMs,
          fieldCls,
          fieldAvailable,
          fieldNote: cwvFieldNote(fieldLcpMs, fieldAvailable),
        } : {}),
      };
    });
  }

  private async gscDaily(customerId: string, period: MonthPeriod): Promise<GscDay[]> {
    const result = await this.db.query(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS day, clicks, impressions, position
         FROM seo_aeo.seo_gsc_daily_stats
        WHERE customer_id = $1::int AND query = '' AND page = ''
          AND stat_date >= $2::date AND stat_date <= $3::date
        ORDER BY stat_date`,
      [customerId, period.fromDate, period.toDate],
    );
    return result.rows.map((row) => ({
      day: String(row.day),
      clicks: Number(row.clicks ?? 0),
      impressions: Number(row.impressions ?? 0),
      position: num(row.position),
    }));
  }

  /** Only windows that do not overlap each other and lie inside the month are summed. */
  private async gscQueryPage(siteIds: string[], period: MonthPeriod): Promise<{ windows: GscWindow[]; queries: ReturnType<typeof aggregateGsc>; pages: ReturnType<typeof aggregateGsc> }> {
    if (!siteIds.length) return { windows: [], queries: [], pages: [] };
    const found = await this.db.query(
      `SELECT DISTINCT to_char(window_start, 'YYYY-MM-DD') AS s, to_char(window_end, 'YYYY-MM-DD') AS e
         FROM seo_agent_gsc_queries
        WHERE site_id = ANY($1::uuid[]) AND window_start >= $2::date AND window_end <= $3::date`,
      [siteIds, period.fromDate, period.toDate],
    );
    const windows = pickNonOverlappingWindows(
      found.rows.map((row) => ({ start: String(row.s), end: String(row.e) })),
      period,
    );
    if (!windows.length) return { windows: [], queries: [], pages: [] };
    const rows = await this.db.query(
      `SELECT to_char(q.window_start, 'YYYY-MM-DD') AS s, to_char(q.window_end, 'YYYY-MM-DD') AS e,
              q.query, q.page, q.clicks, q.impressions, q.position
         FROM seo_agent_gsc_queries q
         JOIN unnest($2::date[], $3::date[]) AS w(ws, we) ON q.window_start = w.ws AND q.window_end = w.we
        WHERE q.site_id = ANY($1::uuid[])`,
      [siteIds, windows.map((w) => w.start), windows.map((w) => w.end)],
    );
    const mapped = rows.rows.map((row) => ({
      windowStart: String(row.s),
      windowEnd: String(row.e),
      clicks: Number(row.clicks ?? 0),
      impressions: Number(row.impressions ?? 0),
      position: num(row.position),
      query: String(row.query ?? ''),
      page: String(row.page ?? ''),
    }));
    const asRows = (key: 'query' | 'page'): GscWindowRow[] => mapped.map((r) => ({
      windowStart: r.windowStart,
      windowEnd: r.windowEnd,
      key: r[key],
      clicks: r.clicks,
      impressions: r.impressions,
      position: r.position,
    }));
    return { windows, queries: aggregateGsc(asRows('query')), pages: aggregateGsc(asRows('page')) };
  }

  private async issues(customerId: string, siteIds: string[], period: MonthPeriod): Promise<IssueRow[]> {
    const technical = await this.db.query(
      `SELECT issue_type, url, severity, status, discovered_at, resolved_at
         FROM seo_aeo.seo_technical_issues
        WHERE customer_id = $1::int
          AND COALESCE(discovered_at, $2::timestamptz) < $3::timestamptz
          AND (status NOT IN ('closed', 'verified') OR COALESCE(resolved_at, discovered_at) >= $2::timestamptz)
        ORDER BY discovered_at NULLS LAST, id
        LIMIT 200`,
      [customerId, period.startsAt, period.endsAt],
    );
    const geo = siteIds.length
      ? await this.db.query(
        `SELECT code, url, severity, status, created_at
           FROM seo_agent_issues
          WHERE site_id = ANY($1::uuid[]) AND category = 'geo'
            AND created_at < $3::timestamptz
            AND (status NOT IN ('closed', 'dismissed', 'fixed', 'resolved') OR created_at >= $2::timestamptz)
          ORDER BY created_at, id
          LIMIT 200`,
        [siteIds, period.startsAt, period.endsAt],
      )
      : { rows: [] };
    const severity = (value: unknown): IssueRow['severity'] => {
      const v = String(value ?? '').toLowerCase();
      return v === 'critical' || v === 'high' || v === 'medium' ? v : 'low';
    };
    return [
      ...technical.rows.map((row): IssueRow => ({
        group: 'technical',
        code: String(row.issue_type ?? ''),
        url: String(row.url ?? ''),
        severity: severity(row.severity),
        status: TECH_STATUS[String(row.status ?? '').toLowerCase()] ?? 'Phát hiện',
        detectedAt: iso(row.discovered_at),
        fixedAt: iso(row.resolved_at),
      })),
      ...geo.rows.map((row): IssueRow => ({
        group: 'geo',
        code: String(row.code ?? ''),
        url: String(row.url ?? ''),
        severity: severity(row.severity),
        status: AGENT_ISSUE_STATUS[String(row.status ?? '').toLowerCase()] ?? 'Phát hiện',
        detectedAt: iso(row.created_at),
        fixedAt: null,
      })),
    ];
  }

  private async audit(siteIds: string[], type: string, period: MonthPeriod): Promise<AuditInfo | null> {
    if (!siteIds.length) return null;
    const result = await this.db.query(
      `SELECT score, pages_checked, started_at
         FROM seo_agent_audits
        WHERE site_id = ANY($1::uuid[]) AND audit_type = $2
          AND started_at >= $3::timestamptz AND started_at < $4::timestamptz
        ORDER BY started_at DESC
        LIMIT 1`,
      [siteIds, type, period.startsAt, period.endsAt],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { score: num(row.score), pagesChecked: num(row.pages_checked), date: ictDate(String(iso(row.started_at))) };
  }

  private async geo(siteIds: string[], period: MonthPeriod): Promise<GeoRow[]> {
    if (!siteIds.length) return [];
    const result = await this.db.query(
      `SELECT p.prompt_text, r.engine, r.brand_mentioned, r.brand_position, r.competitors_mentioned, r.citation_domains, r.ran_at
         FROM seo_agent_geo_results r
         LEFT JOIN seo_agent_geo_prompts p ON p.id = r.prompt_id
        WHERE r.site_id = ANY($1::uuid[])
          AND r.ran_at >= $2::timestamptz AND r.ran_at < $3::timestamptz
          AND r.brand_mentioned IS NOT NULL AND COALESCE(r.error, '') = ''
        ORDER BY r.ran_at, r.engine
        LIMIT 2000`,
      [siteIds, period.startsAt, period.endsAt],
    );
    return result.rows.map((row) => ({
      prompt: String(row.prompt_text ?? ''),
      engine: ENGINE_LABEL[String(row.engine ?? '')] ?? String(row.engine ?? ''),
      brandMentioned: row.brand_mentioned === true,
      mentionPosition: num(row.brand_position),
      competitors: Array.isArray(row.competitors_mentioned) ? row.competitors_mentioned.map(String) : [],
      checkedAt: iso(row.ran_at) as string,
      citedSources: Array.isArray(row.citation_domains) ? row.citation_domains.map(String) : [],
    }));
  }

  private async proposals(customerId: string, period: MonthPeriod): Promise<ProposalRow[]> {
    const result = await this.db.query(
      `SELECT i.id::text, i.external_ref, i.title, i.proposal_type, s.domain, i.workflow_code, i.severity, i.status,
              i.decided_by, i.created_at, i.decided_at, i.decision_note
         FROM seo_agent_items i
         LEFT JOIN seo_agent_sites s ON s.id = i.site_id
        WHERE i.customer_id = $1::bigint AND i.kind = 'proposal'
          AND i.proposal_type NOT IN ('alert', 'report', '${NARRATIVE_PROPOSAL_TYPE}')
          AND i.created_at >= $2::timestamptz AND i.created_at < $3::timestamptz
        ORDER BY i.created_at, i.id
        LIMIT 200`,
      [customerId, period.startsAt, period.endsAt],
    );
    return result.rows.map((row) => ({
      refCode: row.external_ref ? String(row.external_ref) : String(row.id).slice(0, 8),
      title: String(row.title ?? ''),
      type: String(row.proposal_type ?? ''),
      site: String(row.domain ?? ''),
      workflow: String(row.workflow_code ?? ''),
      severity: String(row.severity ?? ''),
      status: ITEM_STATUS[String(row.status ?? '')] ?? String(row.status ?? ''),
      approvedBy: row.status === 'approved' && row.decided_by ? String(row.decided_by) : null,
      createdAt: iso(row.created_at) as string,
      decidedAt: iso(row.decided_at),
      decisionNote: row.decision_note == null || row.decision_note === '' ? null : String(row.decision_note),
    }));
  }

  private async approvals(customerId: string, period: MonthPeriod): Promise<ApprovalLogRow[]> {
    const result = await this.db.query(
      `SELECT e.created_at, e.action, e.actor, e.note, i.title, i.external_ref, i.id::text AS item_id
         FROM seo_agent_item_events e
         JOIN seo_agent_items i ON i.id = e.item_id
        WHERE i.customer_id = $1::bigint AND i.kind = 'proposal'
          AND i.proposal_type NOT IN ('alert', 'report', '${NARRATIVE_PROPOSAL_TYPE}')
          AND e.action IN ('approved', 'approved_partial', 'rejected', 'expired')
          AND e.created_at >= $2::timestamptz AND e.created_at < $3::timestamptz
        ORDER BY e.created_at, e.id
        LIMIT 200`,
      [customerId, period.startsAt, period.endsAt],
    );
    return result.rows.map((row) => ({
      at: iso(row.created_at) as string,
      action: ACTION_LABEL[String(row.action)] ?? String(row.action),
      title: String(row.title ?? ''),
      actor: row.actor == null ? null : String(row.actor),
      approvedBy: (row.action === 'approved' || row.action === 'approved_partial') && row.actor ? String(row.actor) : null,
      note: row.note == null || row.note === '' ? null : String(row.note),
      refCode: row.external_ref ? String(row.external_ref) : String(row.item_id).slice(0, 8),
    }));
  }

  // ---------- narrative items ----------

  async listNarratives(customerId: string, month: string): Promise<NarrativeItem[]> {
    return this.listNarrativesWith(this.db, customerId, month);
  }

  private async listNarrativesWith(exec: SqlQuery, customerId: string, month: string): Promise<NarrativeItem[]> {
    const result = await exec.query(
      `SELECT id::text, status, external_ref, client_id::text, payload_json, created_at, decided_by, decided_at, decision_note
         FROM seo_agent_items
        WHERE proposal_type = '${NARRATIVE_PROPOSAL_TYPE}' AND customer_id = $1::bigint
          AND external_ref LIKE $2
        ORDER BY created_at DESC`,
      [customerId, `report_narrative:${customerId}:${month}:v%`],
    );
    return result.rows
      .map((row): NarrativeItem | null => {
        const version = parseNarrativeVersion(row.external_ref as string);
        if (version == null) return null;
        const payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : (row.payload_json ?? {});
        return {
          id: String(row.id),
          status: String(row.status),
          version,
          clientId: row.client_id == null ? null : String(row.client_id),
          payload: payload as Record<string, unknown>,
          createdAt: iso(row.created_at) as string,
          decidedBy: row.decided_by == null ? null : String(row.decided_by),
          decidedAt: iso(row.decided_at),
          decisionNote: row.decision_note == null ? null : String(row.decision_note),
        };
      })
      .filter((row): row is NarrativeItem => row != null)
      .sort((a, b) => b.version - a.version);
  }

  /**
   * Inserts a new draft unless this customer already has a pending one for the month. The advisory lock makes two
   * simultaneous requests end up with one draft. Returns the id of the existing pending draft when there is one.
   */
  async insertDraft(input: {
    customerId: string;
    clientId: string | null;
    month: string;
    title: string;
    summary: string | null;
    payload: Record<string, unknown>;
    evidence: Record<string, unknown>;
    expiresAt: Date;
    actor: string | null;
  }): Promise<{ created: boolean; id: string; version: number }> {
    const client = this.db.connect ? await this.db.connect() : null;
    const exec: SqlQuery = client ?? this.db;
    await exec.query('BEGIN');
    try {
      await exec.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`report_narrative|${input.customerId}|${input.month}`]);
      const existing = await this.listNarrativesWith(exec, input.customerId, input.month);
      const pending = existing.find((row) => row.status === 'pending');
      if (pending) {
        await exec.query('COMMIT');
        return { created: false, id: pending.id, version: pending.version };
      }
      const version = existing.reduce((max, row) => Math.max(max, row.version), 0) + 1;
      const inserted = await exec.query(
        `INSERT INTO seo_agent_items (
           customer_id, client_id, proposal_type, severity, title, summary, payload_json, evidence_json,
           expires_at, kind, status, external_ref
         ) VALUES ($1::bigint, $2::uuid, '${NARRATIVE_PROPOSAL_TYPE}', 'info', $3, $4, $5::jsonb, $6::jsonb, $7, 'proposal', 'pending', $8)
         RETURNING id::text`,
        [
          input.customerId, input.clientId, input.title, input.summary,
          JSON.stringify({ ...input.payload, version }), JSON.stringify(input.evidence), input.expiresAt,
          narrativeRef(input.customerId, input.month, version),
        ],
      );
      const id = String(inserted.rows[0].id);
      await exec.query(
        `INSERT INTO seo_agent_item_events (item_id, action, actor, note) VALUES ($1::uuid, 'created', $2, 'report_narrative')`,
        [id, input.actor ?? 'agent'],
      );
      await exec.query('COMMIT');
      return { created: true, id, version };
    } catch (err) {
      await exec.query('ROLLBACK');
      throw err;
    } finally {
      client?.release();
    }
  }

  /** Only a pending narrative can be edited. Returns false when the item is not pending. */
  async updateDraft(itemId: string, input: {
    sections: NarrativeSections;
    unverifiedNumbers: string[];
    snapshotHash: string;
    summary: string | null;
    actor: string | null;
    actorUserId: string | null;
  }): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE seo_agent_items
          SET payload_json = payload_json || jsonb_build_object('sections', $2::jsonb, 'unverified_numbers', $3::jsonb, 'edited_by', $4::text, 'snapshot_hash', $6::text),
              summary = $5
        WHERE id = $1::uuid AND status = 'pending' AND proposal_type = '${NARRATIVE_PROPOSAL_TYPE}'
        RETURNING id::text`,
      [itemId, JSON.stringify(input.sections), JSON.stringify(input.unverifiedNumbers), input.actor, input.summary, input.snapshotHash],
    );
    if (!result.rows[0]) return false;
    await this.db.query(
      `INSERT INTO seo_agent_item_events (item_id, action, actor, note, actor_user_id) VALUES ($1::uuid, 'edited', $2, 'report_narrative', $3)`,
      [itemId, input.actor, input.actorUserId],
    );
    return true;
  }
}
