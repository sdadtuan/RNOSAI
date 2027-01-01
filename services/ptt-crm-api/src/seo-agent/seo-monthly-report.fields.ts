import { FieldValues, Scalar, TableValue } from './seo-report-xlsx';
import { MonthlySnapshot, NarrativeSections, NarrativeState } from './seo-monthly-report.types';
import { KPI_TARGET_NUMBERS, formatDateVi } from './seo-monthly-report.util';

export interface FieldContext {
  preparedBy: string | null;
  generatedAt: Date;
}

const WORKFLOWS = new Set(['WF01', 'WF02', 'WF04', 'WF05', 'WF06', 'WF08']);
const KPI_NOTES: Record<number, string> = {
  5: 'Chưa có nguồn dữ liệu TTFB',
  11: 'Chưa có nguồn dữ liệu sitemap',
  12: 'Chưa có nguồn dữ liệu index',
  20: 'Chưa có nguồn dữ liệu triển khai',
};

function date(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function table(rows: Array<Record<string, Scalar>>, extra: Partial<TableValue> = {}): TableValue {
  return { rows, ...extra };
}

function approvedSections(state: NarrativeState): NarrativeSections | null {
  return state.kind === 'approved' ? state.sections : null;
}

/** Window labels printed beside the top tables so that nobody reads them as a whole-month total. */
export function gscWindowLabel(snapshot: MonthlySnapshot): string | null {
  if (!snapshot.gscWindows.length) return null;
  const parts = snapshot.gscWindows.map((w) => `${formatDateVi(w.start)}–${formatDateVi(w.end)}`);
  return `Cửa sổ GSC (không chồng nhau): ${parts.join('; ')}`.slice(0, 250);
}

function hasKpiTarget(sections: NarrativeSections, n: number): number | null {
  return sections.kpi_targets.find((t) => t.kpi_no === n)?.target ?? null;
}

/** Maps a snapshot and the approval state of the narrative to values for field-map.json. No default values: a missing number stays null. */
export function buildFieldValues(snapshot: MonthlySnapshot, narrative: NarrativeState, ctx: FieldContext): FieldValues {
  const sections = approvedSections(narrative);
  const values: FieldValues = {};
  const windowLabel = gscWindowLabel(snapshot);

  values.f_customer_name = { cell: snapshot.customer.name };
  values.f_domain = { cell: snapshot.customer.domain };
  values.f_period_year = { cell: snapshot.period.year };
  values.f_period_month = { cell: snapshot.period.monthNum };
  values.f_account_manager = { cell: snapshot.customer.accountManager };
  values.f_prepared_by = { cell: ctx.preparedBy };
  values.f_sent_date = { cell: null };
  values.f_report_version = { cell: narrative.kind === 'none' ? null : `v${narrative.version}` };
  values.f_generated_at = { cell: ctx.generatedAt };

  values.f_comment_summary = sections
    ? table(sections.summary_lines.map((line) => ({ summary_line: line })))
    : { rows: [], notApproved: true };

  const targetRows = Array.from({ length: 20 }, (_, i): Record<string, Scalar> => {
    const n = i + 1;
    return { target: sections && (KPI_TARGET_NUMBERS as readonly number[]).includes(n) ? hasKpiTarget(sections, n) : null };
  });
  values.t_kpi = sections ? table(targetRows) : { rows: [], notApproved: true };
  values.f_kpi_targets = values.t_kpi;
  values.t_kpi_prev = table(
    Array.from({ length: 20 }, (_, i) => ({ previous_month: snapshot.previousKpis[String(i + 1)] ?? null })),
  );
  values.f_kpi_sitemap_pages = { cell: snapshot.kpis['11'] ?? null };
  values.f_kpi_indexed_pages = { cell: snapshot.kpis['12'] ?? null };
  values.t_kpi_notes = table(
    Array.from({ length: 20 }, (_, i) => {
      const n = i + 1;
      if ((n === 11 || n === 12) && snapshot.kpis[String(n)] != null) return { note: null };
      if (n === 11 && snapshot.kpi11Note) return { note: snapshot.kpi11Note };
      if (n === 12 && snapshot.kpi12Note) return { note: snapshot.kpi12Note };
      return { note: KPI_NOTES[n] ?? null };
    }),
  );

  const cwvRows = snapshot.cwv.map((r) => ({
    url: r.url,
    device: r.device,
    measured_at: date(r.measuredAt),
    performance: r.performance,
    lcp_ms: r.lcpMs,
    cls: r.cls,
    inp_ms: r.inpMs,
    ttfb_ms: r.ttfbMs,
  }));
  values.t_cwv = table(cwvRows, { totalRows: snapshot.cwvTotal });
  values.t_cwv_notes = table(
    snapshot.cwv.map((r) => ({ note: r.fieldNote ?? null })),
    { optional: true },
  );
  values.f_comment_cwv = sections
    ? table(sections.cwv_comments.map((line) => ({ comment_line: line })))
    : { rows: [], notApproved: true };

  const byDay = new Map(snapshot.gscDaily.map((d) => [d.day, d]));
  const dayRows: Array<Record<string, Scalar>> = [];
  const positionRows: Array<Record<string, Scalar>> = [];
  for (let day = 1; day <= snapshot.period.days; day += 1) {
    const key = `${snapshot.period.month}-${String(day).padStart(2, '0')}`;
    const row = byDay.get(key);
    dayRows.push(row ? { clicks: row.clicks, impressions: row.impressions } : {});
    positionRows.push(row && row.impressions > 0 && row.position != null ? { avg_position: row.position } : {});
  }
  values.t_gsc_daily = table(dayRows);
  values.t_gsc_daily_position = table(positionRows, { optional: true });

  const topRows = (rows: MonthlySnapshot['topQueries']) =>
    rows.map((r, i) => ({
      query_or_page: r.key,
      clicks: r.clicks,
      impressions: r.impressions,
      avg_position: r.position,
      clicks_prev: r.clicksPrev,
      position_prev: r.positionPrev,
      note: i === 0 ? windowLabel : null,
    }));
  values.t_top_queries = table(topRows(snapshot.topQueries));
  values.t_top_pages = table(topRows(snapshot.topPages));

  const techCount = snapshot.issues.filter((i) => i.group === 'technical').length;
  const geoCount = snapshot.issues.filter((i) => i.group === 'geo').length;
  values.f_issues_technical_count = { cell: techCount > 0 ? techCount : null };
  values.f_issues_technical_date = { cell: techCount > 0 && snapshot.technicalAudit ? date(snapshot.technicalAudit.date) : null };
  values.f_issues_geo_count = { cell: geoCount > 0 ? geoCount : snapshot.geoAudit ? 0 : null };
  values.f_issues_geo_date = { cell: snapshot.geoAudit ? date(snapshot.geoAudit.date) : null };
  values.f_technical_score = { cell: snapshot.technicalAudit?.score ?? null };
  values.f_technical_score_date = { cell: snapshot.technicalAudit ? date(snapshot.technicalAudit.date) : null };
  values.f_technical_score_note = {
    cell: snapshot.technicalAudit?.pagesChecked != null ? `Đã kiểm ${snapshot.technicalAudit.pagesChecked} trang` : null,
  };
  values.t_issues = table(
    snapshot.issues.map((i) => ({
      issue_code: i.code,
      url: i.url,
      severity: i.severity,
      status: i.status,
      category: i.group === 'technical' ? 'Kỹ thuật' : 'GEO',
      detected_at: date(i.detectedAt),
      fixed_at: date(i.fixedAt),
      owner: null,
      workflow: null,
      note: null,
    })),
    { totalRows: snapshot.issues.length },
  );

  values.t_geo = table(
    snapshot.geo.map((g) => ({
      prompt: g.prompt,
      engine: g.engine,
      brand_mentioned: g.brandMentioned ? 'Có' : 'Không',
      mention_position: g.mentionPosition,
      competitors_mentioned: g.competitors.join(', ') || null,
      checked_at: date(g.checkedAt),
      cited_sources: g.citedSources.join(', ') || null,
      note: null,
    })),
    { totalRows: snapshot.geoTotal },
  );

  values.t_proposals = table(
    snapshot.proposals.map((p) => ({
      ref_code: p.refCode,
      title: p.title,
      type: p.type,
      site: p.site,
      workflow: WORKFLOWS.has(p.workflow) ? p.workflow : 'Khác',
      severity: p.severity,
      priority: null,
      expected_impact: null,
      status: p.status,
      approved_by: p.approvedBy,
      created_at: date(p.createdAt),
      decided_at: date(p.decidedAt),
      action_result: p.decisionNote,
    })),
    { totalRows: snapshot.proposals.length },
  );

  values.t_plan = sections
    ? table(
        sections.plan.map((p) => ({
          task: p.task,
          kpi_affected: p.kpi_affected || null,
          target: p.target || null,
          owner: p.owner || null,
          due_date: /^\d{4}-\d{2}-\d{2}$/.test(p.due_date) ? date(`${p.due_date}T00:00:00+07:00`) : p.due_date || null,
          priority: /^P[123]$/.test(p.priority) ? p.priority : null,
          status: p.status || null,
          note: p.note || null,
        })),
      )
    : { rows: [], notApproved: true };
  values.t_plan_client_support = sections
    ? table(sections.client_support.map((line) => ({ client_support_item: line })))
    : { rows: [], notApproved: true };

  values.t_changelog = table(
    snapshot.approvals.map((a) => ({
      date: date(a.at),
      change: a.title,
      url: null,
      performed_by: a.actor,
      approved_by: a.approvedBy,
      result: a.action,
      related_proposal: a.refCode,
    })),
    { totalRows: snapshot.approvals.length },
  );

  return values;
}
