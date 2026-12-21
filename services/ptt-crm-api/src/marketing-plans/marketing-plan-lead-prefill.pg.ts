import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { readDiscoveryBriefFromAnswers, sessionHasCompleteDiscovery } from '../intake/sales-discovery.util';
import { parseSolutionAiFromStrategy } from '../leads-funnel/solution-ai-draft.util';
import { quoteRowSellAmount, readStoredQuoteSheet, type QuoteSheetLineInput } from '../leads-funnel/quote-sheet.util';
import {
  defaultLeadSlaSettingsPayload,
  mergeLeadSlaSettingsPayload,
  type LeadSlaSettingsPayload,
} from '../lead-sla-settings/lead-sla-settings.defaults';
import { parseCampaignKpi } from '../service-lifecycle/campaign-kpi.util';
import { seedSectionsFromPlan, type MpSectionsMap } from './marketing-plan-sections.util';
import { enrichMarketingPlanSectionsFromLead } from './marketing-plan-lead-prefill.util';
import type {
  MarketingPlanLeadPrefillPack,
  MpLeadPrefillContract,
  MpLeadPrefillImplRow,
  MpLeadPrefillQuoteLine,
} from './marketing-plan-lead-prefill.types';

type DbLike = Pick<Pool, 'query'>;

function parseJson(raw: unknown): unknown {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function ymd(value: unknown): string {
  if (value == null) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  const m = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : text.slice(0, 10);
}

async function loadSlaPayload(db: DbLike): Promise<LeadSlaSettingsPayload> {
  try {
    const result = await db.query(
      `SELECT payload FROM crm_lead_sla_settings WHERE tenant_id = 'default' AND is_active = TRUE ORDER BY id DESC LIMIT 1`,
    );
    const raw = result.rows[0]?.payload;
    if (raw) return mergeLeadSlaSettingsPayload(raw);
  } catch {
    /* table may be absent in test */
  }
  return defaultLeadSlaSettingsPayload();
}

async function loadDiscoveryBrief(db: DbLike, leadId: number) {
  const result = await db.query(
    `SELECT answers_json
       FROM crm_lead_intake_sessions
      WHERE lead_id = $1 AND status = 'completed'
      ORDER BY completed_at DESC NULLS LAST, id DESC
      LIMIT 20`,
    [leadId],
  );
  for (const row of result.rows) {
    const answers = (row as { answers_json?: unknown }).answers_json;
    if (!sessionHasCompleteDiscovery(answers)) continue;
    const brief = readDiscoveryBriefFromAnswers(answers);
    if (brief) return brief;
  }
  return null;
}

async function loadContract(db: DbLike, leadId: number): Promise<MpLeadPrefillContract | null> {
  const result = await db.query(
    `SELECT title, status, amount_vnd, signed_on, starts_on, ends_on, service_slug
       FROM crm_contracts
      WHERE lead_id = $1
      ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id DESC
      LIMIT 1`,
    [leadId],
  );
  const row = result.rows[0] as QueryResultRow | undefined;
  if (!row) return null;
  return {
    title: String(row.title ?? ''),
    status: String(row.status ?? ''),
    amount_vnd: Number(row.amount_vnd ?? 0) || 0,
    signed_on: ymd(row.signed_on),
    starts_on: ymd(row.starts_on),
    ends_on: ymd(row.ends_on),
    service_slug: String(row.service_slug ?? ''),
  };
}

async function loadQuoteLines(db: DbLike, leadId: number): Promise<MpLeadPrefillQuoteLine[]> {
  const ps = await db.query(
    `SELECT id, quote_sheet FROM crm_lead_presales WHERE lead_id = $1 ORDER BY id DESC LIMIT 1`,
    [leadId],
  );
  if (!ps.rows[0]) return [];
  const stored = readStoredQuoteSheet(parseJson((ps.rows[0] as { quote_sheet?: unknown }).quote_sheet));
  const codes = stored.lines.map((l) => l.item_code).filter(Boolean);
  const catalog = new Map<
    string,
    { title: string; group_code: string; group_name: string; hourly_vnd: number }
  >();
  if (codes.length) {
    const cat = await db.query(
      `SELECT i.code AS item_code,
              COALESCE(i.task, i.subtask, i.code) AS title,
              upper(split_part(i.code, '-', 1)) AS group_code,
              COALESCE(g.name, upper(split_part(i.code, '-', 1))) AS group_name,
              0::numeric AS hourly_vnd
         FROM crm_service_items i
         LEFT JOIN crm_services s ON s.id = i.service_id
         LEFT JOIN crm_service_groups g ON g.id = s.group_id
        WHERE i.code = ANY($1::text[])`,
      [codes],
    );
    for (const row of cat.rows) {
      const code = String(row.item_code ?? '').trim();
      if (!code) continue;
      catalog.set(code, {
        title: String(row.title ?? code),
        group_code: String(row.group_code ?? ''),
        group_name: String(row.group_name ?? ''),
        hourly_vnd: Number(row.hourly_vnd ?? 0) || 0,
      });
    }
  }

  const out: MpLeadPrefillQuoteLine[] = [];
  for (const line of stored.lines) {
    const snapRec = asRecord(line.pricing_snapshot);
    const catSnap = asRecord(snapRec.catalog_snapshot_json);
    const meta = catalog.get(line.item_code);
    const title =
      String(catSnap.task ?? catSnap.subtask ?? catSnap.title ?? '').trim() ||
      meta?.title ||
      line.item_code;
    const groupCode = meta?.group_code || line.item_code.split('-')[0]?.toUpperCase() || '';
    const groupName = meta?.group_name || groupCode;
    const qty = line.qty != null && line.qty > 0 ? line.qty : 1;
    const hours = Number(line.hours ?? 0) || 0;
    const amount = quoteRowSellAmount({
      included: line.included,
      chargeable: true,
      qty,
      hours,
      hourly_vnd: meta?.hourly_vnd ?? 0,
      amount_vnd: Number(snapRec.amount_vnd ?? 0) || 0,
      pricing_snapshot: line.pricing_snapshot,
    });
    out.push({
      item_code: line.item_code,
      title,
      group_code: groupCode,
      group_name: groupName,
      qty,
      hours,
      staff_id: line.staff_id,
      amount_vnd: amount,
      included: line.included,
    });
  }
  return out;
}

async function loadImplRows(db: DbLike, leadId: number): Promise<MpLeadPrefillImplRow[]> {
  const proj = await db.query(`SELECT id FROM crm_impl_projects WHERE lead_id = $1 LIMIT 1`, [leadId]);
  const projectId = Number(proj.rows[0]?.id ?? 0);
  if (!projectId) return [];
  const plan = await db.query(`SELECT id, effective_version_id FROM crm_impl_plans WHERE project_id = $1`, [projectId]);
  let versionId = Number(plan.rows[0]?.effective_version_id ?? 0);
  if (!versionId) {
    const ver = await db.query(
      `SELECT id FROM crm_impl_plan_versions WHERE plan_id = $1 ORDER BY id DESC LIMIT 1`,
      [plan.rows[0]?.id],
    );
    versionId = Number(ver.rows[0]?.id ?? 0);
  }
  if (!versionId) return [];
  const rows = await db.query(
    `SELECT item_code, title, group_code, group_name, planned_hours, deadline, assignee_staff_id, source
       FROM crm_impl_plan_rows
      WHERE version_id = $1
      ORDER BY sort_order NULLS LAST, id`,
    [versionId],
  );
  return rows.rows.map((row) => ({
    item_code: String(row.item_code ?? ''),
    title: String(row.title ?? row.item_code ?? ''),
    group_code: String(row.group_code ?? ''),
    group_name: String(row.group_name ?? ''),
    planned_hours: row.planned_hours != null ? Number(row.planned_hours) : null,
    deadline: ymd(row.deadline),
    assignee_staff_id: row.assignee_staff_id != null ? Number(row.assignee_staff_id) : null,
    source: String(row.source ?? ''),
  }));
}

async function loadCampaignKpi(db: DbLike, leadId: number) {
  const result = await db.query(
    `SELECT campaign_kpi_json FROM crm_service_lifecycle WHERE lead_id = $1 ORDER BY id DESC LIMIT 1`,
    [leadId],
  );
  const raw = (result.rows[0] as { campaign_kpi_json?: unknown } | undefined)?.campaign_kpi_json;
  if (!raw) return null;
  const state = parseCampaignKpi(raw);
  return state.targets;
}

async function loadStaffRefs(db: DbLike): Promise<Array<{ id: number; name: string }>> {
  const result = await db.query(`SELECT id, COALESCE(name, '') AS name FROM crm_staff WHERE active = TRUE ORDER BY id`);
  return result.rows.map((row) => ({ id: Number(row.id), name: String(row.name ?? '') }));
}

export async function loadMarketingPlanLeadPrefillPack(
  db: DbLike,
  leadId: number,
  planRow?: Record<string, unknown> | null,
): Promise<MarketingPlanLeadPrefillPack> {
  const brief = await loadDiscoveryBrief(db, leadId);
  const strategy = planRow?.strategy_framework_json ?? null;
  const solution = parseSolutionAiFromStrategy(strategy);
  const prof = asRecord(parseJson(planRow?.target_market_prof_json));
  const clientBrief = asRecord(prof.client_brief);
  const quote_lines = await loadQuoteLines(db, leadId);
  let quote_total_vnd = 0;
  const groupSet = new Set<string>();
  for (const line of quote_lines) {
    if (line.included) {
      quote_total_vnd += line.amount_vnd;
      if (line.group_name) groupSet.add(line.group_name);
    }
  }
  const contract = await loadContract(db, leadId);
  const impl_rows = await loadImplRows(db, leadId);
  const campaign_kpi = await loadCampaignKpi(db, leadId);
  const sla = await loadSlaPayload(db);

  return {
    lead_id: leadId,
    brief,
    solution,
    client_brief: clientBrief,
    quote_lines,
    quote_total_vnd,
    quote_group_names: [...groupSet],
    contract,
    impl_rows,
    campaign_kpi,
    sla,
    staff: await loadStaffRefs(db),
  };
}

export async function seedAndEnrichSectionsFromPlan(
  db: DbLike,
  plan: Record<string, unknown> | null | undefined,
): Promise<MpSectionsMap> {
  let sections = seedSectionsFromPlan(plan);
  const leadId = Number(plan?.lead_id ?? 0);
  if (leadId > 0) {
    const pack = await loadMarketingPlanLeadPrefillPack(db, leadId, plan);
    sections = enrichMarketingPlanSectionsFromLead(sections, pack).sections;
  }
  return sections;
}