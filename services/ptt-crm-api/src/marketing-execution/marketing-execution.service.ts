import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {createReadStream, existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { ensureUtf8Mime, isMarkdownFile, renderMarkdownHtml } from '../common/file-stream.util';
import * as path from 'path';
import type { Response } from 'express';
import { statusAfterAssigneeChange } from '../leads-contract/impl-task-sync.util';
import { MarketingPlanWorkspacePg } from '../marketing-plans/marketing-plan-workspace.pg';
import { normalizeWorkPlanItems, workPlanTaskSourceKey } from '../marketing-plans/marketing-plan-impl-tasks.util';
import { readStoredQuoteSheet } from '../leads-funnel/quote-sheet.util';
import { CAMPAIGN_KPI_METRIC_KEYS, CAMPAIGN_KPI_METRIC_LABELS, parseCampaignKpi } from '../service-lifecycle/campaign-kpi.util';
import {
  MP_SECTION_KEYS,
  MP_SECTION_META,
  MP_WORKFLOW_LABELS,
  normalizeWorkflowStatus,
  parseSectionsJson,
  type MpSectionsMap,
} from '../marketing-plans/marketing-plan-sections.util';
import { MarketingExecutionPg } from './marketing-execution.pg';
import { loadStaffWorkload } from './mx-staff-workload.pg';
import {
  asRecord,
  asRows,
  computeTaskSla,
  deriveItemStatus,
  endOfDaySaigon,
  groupCodeOf,
  IMPL_TASK_STATUS_LABELS,
  iso,
  laneOfGroup,
  MX_ITEM_KINDS,
  MX_ITEM_STATUS_LABELS,
  MX_SERVICE_GROUPS,
  nextItemCode,
  adjustmentForTask,
  EXCEPTION_CLOSED_ERROR,
  EXCEPTION_PENDING_ERROR,
  exceptionStaffError,
  isClosedTaskStatus,
  isRealCalendarDate,
  parseLooseNumber,
  pct,
  shouldSeedMissingTasks,
  staffIsActive,
  str,
  sumPlannedHours,
  taskStatusPatchError,
  ymd,
  type MxItemKind,
} from './marketing-execution.util';
import {
  attachmentNames,
  budgetAdsActual,
  clientAdsActuals,
  crmPatchError,
  effectiveSpend,
  hoursPatchError,
  kpiPatchError,
  leadsPatchError,
  manualActual,
  overlayAdsRows,
  overlayFunnelRow,
  overlayKpi,
  overlayPublish,
  performanceTotals,
  publishPatchError,
  resolveTaskHours,
  sourcedFile,
  spendPatchDecision,
  type MxActual,
  type MxSourcedFile,
  type PerfCampaign,
} from './marketing-execution.actuals';
import {
  diffInheritedSeed,
  entryCountsTowardSpend,
  needsCapConfirm,
  planChannels,
  readCrmInfo,
  resolveModules,
  summarizeExecutionMoney,
  type ServiceHint,
} from './marketing-execution.seed';
import {
  applyItemStaffing,
  assigneeForNewItem,
  itemAssigneePatchError,
  itemDuePatchError,
  taskPlanPatchError,
  teamStaffIds,
  workPlanSeedIsPending,
  type ItemStaffing,
} from './marketing-execution.staffing';

export type MxActor = {
  email: string;
  staffId: number | null;
  position: string;
  internal: boolean;
  canEdit: boolean;
};

const LEADER_CODES = new Set(['mkl', 'mkt-01', 'mkt01']);
const SUPER_CODES = new Set(['super-admin', 'super_admin']);
const MX_FILE_MAX = 50 * 1024 * 1024;

type MxCtx = Awaited<ReturnType<MarketingExecutionService['loadContext']>>;
type MxBudget = Awaited<ReturnType<MarketingExecutionService['budget']>>;
type MxKpi = Awaited<ReturnType<MarketingExecutionService['kpis']>>[number];
type MxSubmission = Awaited<ReturnType<MarketingExecutionService['submissions']>>[number];

export type MxTask = {
  id: number;
  code: string;
  source_key: string;
  from_marketing_plan: boolean;
  group_code: string;
  group_name: string;
  lane: string;
  item_code: string;
  title: string;
  qty: number;
  planned_hours: number | null;
  actual_hours: number | null;
  assignee_staff_id: number | null;
  assignee_name: string;
  assignee_position: string;
  assignee_is_ai?: boolean;
  deadline: string | null;
  due_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  status: string;
  status_label: string;
  sla_code: string;
  sla_label: string;
  sla_pct: number | null;
  acceptance: string;
  notes: string;
  blocker: string;
  adjusted: boolean;
  adjusted_note: string;
  hours?: MxActual;
  files?: MxSourcedFile[];
};

export type MxItem = {
  id: number;
  kind: MxItemKind;
  code: string;
  title: string;
  group_code: string | null;
  task_id: number | null;
  assignee_staff_id: number | null;
  assignee_name: string;
  channel: string;
  format: string;
  status: string;
  status_label: string;
  due_date: string | null;
  handoff_date: string | null;
  publish_at: string | null;
  cost_vnd: number;
  notes: string;
  data: Record<string, unknown>;
  brief: Record<string, unknown>;
  updated_at: string | null;
  staffing?: ItemStaffing;
  actuals?: {
    spend?: MxActual;
    leads?: MxActual;
    conversions?: MxActual;
    publish_at?: MxActual;
    actual?: MxActual;
    converted?: MxActual;
  };
  files?: MxSourcedFile[];
};

function isLeader(a: MxActor) {
  return LEADER_CODES.has(a.position);
}
function isCeo(a: MxActor) {
  return a.position === 'ceo';
}
function isSuper(a: MxActor) {
  return a.internal || SUPER_CODES.has(a.position);
}

function money(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v) : 0;
}

function cleanText(v: unknown, max = 4000): string {
  return String(v ?? '').trim().slice(0, max);
}

function cleanDate(v: unknown): string | null {
  return ymd(v);
}

function cleanTs(v: unknown): string | null {
  const text = String(v ?? '').trim();
  if (!text) return null;
  // datetime-local "2026-12-04T09:00" → treat as Saigon time
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(text);
  if (m) return new Date(`${m[1]}T${m[2]}:${m[3]}:00+07:00`).toISOString();
  return iso(text);
}

function dataRoot(): string {
  return path.resolve(process.env.PTT_MX_DATA_DIR || path.join(process.cwd(), 'data', 'marketing-execution'));
}

function safeName(name: string): string {
  const base = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim();
  return base.slice(-120) || 'file';
}

@Injectable()
export class MarketingExecutionService {
  constructor(
    private readonly pg: MarketingExecutionPg,
    private readonly mp: MarketingPlanWorkspacePg,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Context                                                             */
  /* ------------------------------------------------------------------ */

  async loadContext(leadId: number) {
    const lead = await this.pg.one(
      `SELECT l.sqlite_lead_id AS id, l.full_name, l.company_name, l.phone, l.email, l.created_at,
              ps.quote_approved_at, ps.contract_created_at, ps.contract_signed_at, ps.assigned_am,
              ps.implementation_handoff_status, COALESCE(am.name, '') AS am_name
         FROM crm_leads l
         LEFT JOIN crm_lead_presales ps ON ps.lead_id = l.sqlite_lead_id
         LEFT JOIN crm_staff am ON am.id = ps.assigned_am
        WHERE l.sqlite_lead_id = $1
        ORDER BY ps.id DESC NULLS LAST
        LIMIT 1`,
      [leadId],
    );
    if (!lead) throw new NotFoundException({ error: 'Không tìm thấy Lead' });
    const contract = await this.pg.one(
      `SELECT c.id, c.title, c.status, c.amount_vnd, c.starts_on, c.ends_on, c.signed_on, c.reference_code, c.service_slug,
              (SELECT a.decided_at FROM crm_contract_approvals a
                WHERE a.contract_id = c.id AND lower(a.status) IN ('approved', 'da_duyet')
                ORDER BY a.decided_at DESC NULLS LAST LIMIT 1) AS approved_at
         FROM crm_contracts c
        WHERE c.lead_id = $1
        ORDER BY CASE WHEN c.status = 'active' THEN 0 ELSE 1 END, c.id DESC
        LIMIT 1`,
      [leadId],
    );
    const planIdRow = await this.pg.one<{ id: string }>(
      `SELECT id FROM crm_marketing_plans WHERE lead_id = $1 AND plan_kind = 'official' ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    const plan = planIdRow ? await this.mp.getPlanRecord(Number(planIdRow.id)) : null;
    const ws = await this.pg.one(`SELECT * FROM crm_mx_workspaces WHERE lead_id = $1`, [leadId]);
    const project = await this.pg.one(
      `SELECT p.*, COALESCE(s.name, '') AS leader_name
         FROM crm_impl_projects p
         LEFT JOIN crm_staff s ON s.id = p.marketing_leader_id
        WHERE p.lead_id = $1`,
      [leadId],
    );
    const workflow = plan ? normalizeWorkflowStatus(str(plan.mp_workflow_status)) : null;
    const gateRequired = Boolean(plan?.mp_gate_required);
    let state: 'legacy' | 'no_plan' | 'not_ready' | 'ready' | 'active';
    if (ws) state = 'active';
    else if (!plan) state = 'no_plan';
    else if (!gateRequired && workflow !== 'approved') state = 'legacy';
    else if (workflow === 'approved') state = 'ready';
    else state = 'not_ready';
    const snapshot = asRecord(ws?.snapshot_json);
    const sections: MpSectionsMap | null = ws && snapshot.sections
      ? parseSectionsJson(snapshot.sections)
      : plan
        ? parseSectionsJson(plan.mp_sections_json)
        : null;
    return { lead, contract, plan, ws, project, workflow, gateRequired, state, sections };
  }

  private viewer(actor: MxActor, project: Record<string, unknown> | null) {
    const leader =
      isLeader(actor) ||
      (actor.staffId != null && project?.marketing_leader_id != null && Number(project.marketing_leader_id) === actor.staffId);
    return {
      is_leader: leader,
      is_ceo: isCeo(actor),
      is_super_admin: isSuper(actor),
      can_activate: leader || isSuper(actor) || isCeo(actor),
      can_edit: actor.canEdit,
      can_review: leader || isSuper(actor) || isCeo(actor),
      can_decide_exception: isCeo(actor) || isSuper(actor),
    };
  }

  private planMeta(ctx: MxCtx) {
    const p = ctx.plan;
    if (!p) return null;
    const wf = ctx.workflow ?? 'draft';
    return {
      id: Number(p.id),
      code: str(p.code),
      name: str(p.name),
      workflow_status: wf,
      workflow_label: MP_WORKFLOW_LABELS[wf] ?? wf,
      version: Number(p.mp_version ?? 0),
      version_label: `V${Math.max(1, Number(p.mp_version ?? 0))}.0`,
      submitted_at: iso(p.mp_submitted_at),
      approved_at: iso(p.mp_approved_at),
      approved_by: str(p.mp_approved_by),
      gate_required: ctx.gateRequired,
      href: `/crm/marketing-plan/${Number(p.id)}`,
      owner_name: str(p.owner_name),
    };
  }

  private leadMeta(ctx: MxCtx) {
    const l = ctx.lead;
    return {
      id: Number(l.id),
      name: str(l.company_name) || str(l.full_name) || `Lead #${l.id}`,
      contact_name: str(l.full_name),
      company_name: str(l.company_name),
      phone: str(l.phone),
      email: str(l.email),
      am_name: str(l.am_name),
      created_at: iso(l.created_at),
      href: `/crm/leads/${Number(l.id)}`,
    };
  }

  private contractMeta(ctx: MxCtx) {
    const c = ctx.contract;
    if (!c) return null;
    const amount = money(c.amount_vnd);
    return {
      id: Number(c.id),
      code: str(c.reference_code) || `HĐ-${String(c.id).padStart(4, '0')}`,
      title: str(c.title),
      status: str(c.status),
      amount_vnd: amount > 0 ? amount : null,
      starts_on: ymd(c.starts_on),
      ends_on: ymd(c.ends_on),
      signed_on: ymd(c.signed_on),
      approved_at: iso(c.approved_at) ?? iso(ctx.lead.contract_signed_at),
    };
  }

  private activationMeta(ctx: MxCtx) {
    if (!ctx.ws) return null;
    return {
      activated_at: iso(ctx.ws.activated_at),
      activated_by: str(ctx.ws.activated_by),
      cycle_start: ymd(ctx.ws.cycle_start),
      cycle_end: ymd(ctx.ws.cycle_end),
      project_id: ctx.ws.project_id != null ? Number(ctx.ws.project_id) : null,
      project_code: str(ctx.project?.project_code) || `PTT-L${ctx.lead.id}`,
      leader_name: str(ctx.project?.leader_name),
      mp_version: Number(ctx.ws.mp_version ?? 0),
    };
  }

  /* Tasks + live SLA */
  private async loadTasks(projectId: number | null, activatedAt: string | null): Promise<MxTask[]> {
    if (!projectId) return [];
    const rows = await this.pg.q(
      `SELECT t.*, COALESCE(s.name, '') AS assignee_name, COALESCE(pos.code, '') AS assignee_position,
                COALESCE(s.is_ai_agent, FALSE) AS assignee_is_ai
         FROM crm_impl_tasks t
         LEFT JOIN crm_staff s ON s.id = t.assignee_staff_id
         LEFT JOIN crm_positions pos ON pos.id = s.position_id
        WHERE t.project_id = $1 AND t.status <> 'HUY'
        ORDER BY t.deadline NULLS LAST, t.id`,
      [projectId],
    );
    const now = new Date();
    return rows.map((t) => {
      const group = groupCodeOf(t.group_code, t.item_code);
      const due = t.scheduled_due_at ? new Date(str(t.scheduled_due_at)) : endOfDaySaigon(ymd(t.deadline));
      const start = t.scheduled_start_at ?? t.activated_at ?? activatedAt ?? t.created_at;
      const sla = computeTaskSla({ status: str(t.status), start: start ? new Date(str(start)) : null, due, now });
      const sourceKey = str(t.source_key);
      return {
        id: Number(t.id),
        code: `T-${String(t.id).padStart(4, '0')}`,
        source_key: sourceKey,
        from_marketing_plan: /^MP\|\d+\|/.test(sourceKey),
        group_code: group,
        group_name: MX_SERVICE_GROUPS.find((g) => g.code === group)?.name ?? (group === 'KHAC' ? 'Khác' : group),
        lane: laneOfGroup(group),
        item_code: str(t.item_code),
        title: str(t.title),
        qty: Number(t.qty ?? 1) || 1,
        planned_hours: t.planned_hours != null ? Number(t.planned_hours) : null,
        actual_hours: t.actual_hours != null ? Number(t.actual_hours) : null,
        assignee_staff_id: t.assignee_staff_id != null ? Number(t.assignee_staff_id) : null,
        assignee_name: str(t.assignee_name),
        assignee_position: str(t.assignee_position),
        assignee_is_ai: t.assignee_is_ai === true,
        deadline: ymd(t.deadline),
        due_at: due ? due.toISOString() : null,
        accepted_at: iso(t.accepted_at),
        completed_at: iso(t.completed_at),
        status: str(t.status),
        status_label: IMPL_TASK_STATUS_LABELS[str(t.status)] ?? str(t.status),
        sla_code: sla.code,
        sla_label: sla.label,
        sla_pct: sla.pct,
        acceptance: str(t.acceptance_criteria),
        notes: str(t.notes),
        blocker: str(t.blocker),
        adjusted: false,
        adjusted_note: '',
      };
    });
  }

  private async tasksForLead(leadId: number): Promise<MxTask[]> {
    const project = await this.pg.one(`SELECT id FROM crm_impl_projects WHERE lead_id = $1`, [leadId]);
    if (!project) return [];
    const ws = await this.pg.one(`SELECT activated_at FROM crm_mx_workspaces WHERE lead_id = $1`, [leadId]);
    return this.loadTasks(Number(project.id), iso(ws?.activated_at));
  }

  /* Summary for Lead step 7 */
  async summary(leadId: number, actor: MxActor) {
    const ctx = await this.loadContext(leadId);
    const viewer = this.viewer(actor, ctx.project);
    const base = {
      lead_id: leadId,
      state: ctx.state,
      gate_required: ctx.gateRequired,
      plan: this.planMeta(ctx),
      contract: this.contractMeta(ctx),
      viewer,
      execution_href: `/crm/leads/${leadId}/execution`,
      activation: this.activationMeta(ctx),
    };
    if (ctx.state !== 'active') {
      return { ...base, timeline: this.timeline(ctx, null), cards: null };
    }
    const loadedTasks = await this.loadTasks(this.projectIdOf(ctx), iso(ctx.ws?.activated_at));
    const loadedItems = await this.items(leadId);
    const sources = await this.loadActualSources(leadId, loadedTasks.map((t) => t.id));
    const tasks = loadedTasks.map((t) => this.applyTaskActuals(t, sources, []));
    const items = loadedItems.map((item) => this.applyItemActuals(item, sources, []));
    const budget = await this.budget(ctx, items);
    const kpis = this.overlayKpiRows(await this.kpis(leadId), sources.campaigns);
    return { ...base, timeline: this.timeline(ctx, tasks), cards: this.cards(tasks, budget, kpis) };
  }

  private projectIdOf(ctx: MxCtx): number | null {
    if (ctx.ws?.project_id != null) return Number(ctx.ws.project_id);
    return ctx.project ? Number(ctx.project.id) : null;
  }

  private timeline(ctx: MxCtx, tasks: MxTask[] | null) {
    const contract = this.contractMeta(ctx);
    const total = tasks?.length ?? 0;
    const done = tasks?.filter((t) => t.status === 'HOAN_THANH').length ?? 0;
    const steps: Array<{ key: string; label: string; at: string | null; detail?: string | null }> = [
      { key: 'lead', label: 'Tạo Lead', at: iso(ctx.lead.created_at) },
      { key: 'quote', label: 'Báo giá', at: iso(ctx.lead.quote_approved_at) },
      { key: 'contract', label: 'Ký HĐ', at: contract?.approved_at ?? iso(ctx.lead.contract_signed_at) },
      { key: 'mp_approve', label: 'Duyệt Marketing Plan', at: ctx.workflow === 'approved' ? iso(ctx.plan?.mp_approved_at) : null },
      { key: 'activate', label: 'Bấm Triển Khai', at: iso(ctx.ws?.activated_at) },
      {
        key: 'running',
        label: 'Đang triển khai',
        at: null,
        detail: ctx.ws ? (total ? `${done}/${total} việc · ${pct(done, total) ?? 0}%` : 'Chưa có việc') : null,
      },
    ];
    let current = steps.findIndex((s) => !s.at && s.key !== 'running');
    if (current < 0) current = steps.length - 1;
    return steps.map((s, i) => ({
      ...s,
      done: s.key === 'running' ? Boolean(ctx.ws) && total > 0 && done === total : Boolean(s.at),
      current: i === current,
    }));
  }

  private cards(tasks: MxTask[], budget: MxBudget, kpis: MxKpi[]) {
    const total = tasks.length;
    const done = tasks.filter((t) => t.status === 'HOAN_THANH').length;
    const staff = new Set(tasks.map((t) => t.assignee_staff_id).filter((x) => x != null));
    const withTarget = kpis.filter((k) => k.achieved_pct != null);
    const achieved = withTarget.filter((k) => (k.achieved_pct ?? 0) >= 100).length;
    return {
      progress: {
        total,
        done,
        pct: pct(done, total) ?? 0,
        in_progress: tasks.filter((t) => t.status === 'DANG_THUC_HIEN').length,
        overdue: tasks.filter((t) => t.sla_code === 'qua_han').length,
        warning: tasks.filter((t) => t.sla_code === 'canh_bao' || t.sla_code === 'sap_tre').length,
        waiting_review: tasks.filter((t) => t.sla_code === 'cho_duyet').length,
      },
      staff: {
        count: staff.size,
        unassigned: tasks.filter((t) => t.assignee_staff_id == null).length,
      },
      budget: {
        planned_vnd: budget.total_planned_vnd,
        spent_vnd: budget.total_spent_vnd,
        cap_vnd: budget.contract_cap_vnd,
        burn_pct: budget.burn_pct,
        spend_label: budget.ads_actual?.source_label ?? null,
        spend_fallback: budget.ads_actual?.fallback ?? true,
      },
      kpi: {
        total: kpis.length,
        measured: withTarget.length,
        achieved,
        avg_pct: withTarget.length
          ? Math.round((withTarget.reduce((s, k) => s + Math.min(200, k.achieved_pct ?? 0), 0) / withTarget.length) * 10) / 10
          : null,
      },
    };
  }

  /* Full workspace bundle. Opening an active workspace inserts only missing inherited rows. */
  async bundle(leadId: number, actor: MxActor) {
    const ctx = await this.loadContext(leadId);
    if (ctx.ws && ctx.sections) {
      const extras = await this.seedExtras(leadId, ctx.sections);
      await this.pg.tx(async (client) => {
        await this.seedInherited(client, leadId, ctx.sections!, actor.email, extras);
      });
      if (ctx.plan) await this.seedMissingTasks(leadId, Number(ctx.plan.id), ctx.sections, actor.email);
    }
    const viewer = this.viewer(actor, ctx.project);
    const active = Boolean(ctx.ws);
    const loadedTasks = active ? await this.loadTasks(this.projectIdOf(ctx), iso(ctx.ws?.activated_at)) : [];
    const sections = ctx.sections;
    const items = active ? await this.items(leadId) : [];
    const submissions = active ? await this.submissions(leadId) : [];
    const sources = active ? await this.loadActualSources(leadId, loadedTasks.map((t) => t.id)) : null;
    const tasks = sources ? loadedTasks.map((t) => this.applyTaskActuals(t, sources, submissions)) : loadedTasks;
    const staffedItems = items.map((it) => applyItemStaffing(it, tasks));
    const latestByCode = new Map<string, MxSubmission>();
    for (const s of submissions) {
      const prev = latestByCode.get(s.deliverable_code);
      if (!prev || s.version > prev.version) latestByCode.set(s.deliverable_code, s);
    }
    const shownPublish = (it: MxItem) => {
      const over = it.actuals?.publish_at;
      if (over && !over.fallback && typeof over.value === 'string' && over.value) return over.value;
      return it.publish_at;
    };
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const decorated = staffedItems.map((it) => {
      const withActuals = sources ? this.applyItemActuals(it, sources, this.filesForItem(it, submissions, sources.taskFiles)) : it;
      const latest = latestByCode.get(withActuals.code) ?? null;
      const review = latest ? latest.status : null;
      const linkedTask = withActuals.task_id != null ? taskById.get(withActuals.task_id) ?? null : null;
      const syncedStatus = deriveItemStatus({
        currentStatus: withActuals.status,
        taskStatus: linkedTask?.status ?? null,
        reviewStatus: review,
      });
      return {
        ...withActuals,
        status: syncedStatus,
        status_label: MX_ITEM_STATUS_LABELS[syncedStatus] ?? withActuals.status_label,
        review_status: review,
        review_label:
          review === 'approved' ? 'Đã duyệt' : review === 'returned' ? 'Cần sửa' : review === 'pending' ? 'Chờ duyệt' : 'Chưa nộp',
        latest_version: latest?.version ?? 0,
      };
    });
    const byKind = (k: MxItemKind) => decorated.filter((i) => i.kind === k);
    const calendar = decorated
      .filter((i) => (i.kind === 'content' || i.kind === 'media') && shownPublish(i))
      .sort((a, b) => String(shownPublish(a)).localeCompare(String(shownPublish(b))))
      .map((i) => ({
        item_id: i.id,
        deliverable_code: i.code,
        kind: i.kind,
        title: i.title,
        channel: i.channel,
        format: i.format,
        publish_at: shownPublish(i),
        assignee_name: i.staffing?.group_people?.length ? i.staffing.source_label : i.assignee_name,
        ready: i.review_status === 'approved',
        review_label: i.review_label,
        status_label: i.review_status === 'approved' ? 'Sẵn sàng đăng' : 'Chờ duyệt',
      }));
    const budget = await this.budget(ctx, decorated);
    const kpis = active ? this.overlayKpiRows(await this.kpis(leadId), sources?.campaigns ?? []) : [];
    const exceptions = active ? await this.exceptions(leadId) : [];
    const workload = await loadStaffWorkload(this.pg.db);
    const memberIds = new Set(teamStaffIds(tasks, decorated));
    const leaderId = ctx.project?.marketing_leader_id != null ? Number(ctx.project.marketing_leader_id) : null;
    const activeTeam = workload
      .filter((w) => memberIds.has(w.staff_id))
      .map((w) => {
        const mine = tasks.filter((t) => t.assignee_staff_id === w.staff_id);
        return {
          ...w,
          inactive: false,
          project_tasks: mine.length,
          project_open: mine.filter((t) => t.status !== 'HOAN_THANH').length,
          // planned_hours as stored; qty is not applied (see sumPlannedHours).
          project_hours: sumPlannedHours(mine),
          project_items: decorated.filter((i) => i.assignee_staff_id === w.staff_id).length,
          is_leader: leaderId === w.staff_id,
        };
      });
    const covered = new Set(activeTeam.map((m) => m.staff_id));
    const missingIds = [
      ...new Set(
        tasks
          .filter(
            (t) =>
              !isClosedTaskStatus(t.status) &&
              t.assignee_staff_id != null &&
              t.assignee_staff_id > 0 &&
              !covered.has(t.assignee_staff_id),
          )
          .map((t) => Number(t.assignee_staff_id)),
      ),
    ].sort((a, b) => a - b);
    const inactiveTeam = missingIds.length ? await this.inactiveTeamRows(missingIds, tasks, decorated, leaderId) : [];
    const team = [...activeTeam, ...inactiveTeam].sort(
      (a, b) => Number(b.is_leader) - Number(a.is_leader) || b.project_tasks - a.project_tasks,
    );
    const scope = this.scope(sections);
    const groups = MX_SERVICE_GROUPS.map((g) => ({
      ...g,
      task_count: tasks.filter((t) => t.group_code === g.code).length,
      scope_count: scope.find((s) => s.group_code === g.code)?.items.length ?? 0,
    }));
    const taskStats = {
      total: tasks.length,
      cho_nhan: tasks.filter((t) => t.status === 'CHO_NHAN').length,
      dang_lam: tasks.filter((t) => t.status === 'DANG_THUC_HIEN').length,
      cho_duyet: tasks.filter((t) => t.status === 'CHO_NGHIEM_THU').length,
      can_sua: tasks.filter((t) => t.status === 'CAN_SUA').length,
      hoan_thanh: tasks.filter((t) => t.status === 'HOAN_THANH').length,
      qua_han: tasks.filter((t) => t.sla_code === 'qua_han').length,
      canh_bao: tasks.filter((t) => t.sla_code === 'canh_bao').length,
      sap_tre: tasks.filter((t) => t.sla_code === 'sap_tre').length,
    };
    const serviceHints = await this.quoteServiceHints(leadId);
    const modules = resolveModules({
      sections,
      items: decorated,
      tasks: tasks.map((t) => ({ group_code: t.group_code, group_name: t.group_name, title: t.title, item_code: t.item_code })),
      services: serviceHints,
      serviceSlug: `${str(ctx.contract?.service_slug)} ${str(asRecord(sections?.brief?.content).package)}`,
    });
    return {
      lead: this.leadMeta(ctx),
      contract: this.contractMeta(ctx),
      plan: this.planMeta(ctx),
      state: ctx.state,
      gate_required: ctx.gateRequired,
      activation: this.activationMeta(ctx),
      viewer,
      timeline: this.timeline(ctx, active ? tasks : null),
      cards: active ? this.cards(tasks, budget, kpis) : null,
      sections,
      section_meta: MP_SECTION_META,
      section_keys: MP_SECTION_KEYS,
      groups,
      scope,
      tasks: tasks.map((t) => ({ ...t, ...adjustmentForTask(t.id, exceptions) })),
      task_stats: taskStats,
      team,
      modules,
      plan_channels: planChannels(sections),
      crm_info: readCrmInfo(sections),
      client_ads: sources ? clientAdsActuals(sources.campaigns) : null,
      items: { content: byKind('content'), media: byKind('media'), ads: byKind('ads'), crm: byKind('crm') },
      calendar,
      submissions,
      exceptions,
      budget,
      kpis,
      report: this.report(tasks, decorated, budget, kpis, submissions),
      staff_options: workload.map((w) => ({
        id: w.staff_id,
        name: w.name,
        position_code: w.position_code,
        status: w.status,
        status_label: w.status_label,
        open_tasks: w.open_tasks,
      })),
      item_status_labels: MX_ITEM_STATUS_LABELS,
    };
  }

  private scope(sections: MpSectionsMap | null) {
    if (!sections) return [];
    const items = asRows(sections.work_plan?.content?.items);
    const map = new Map<string, { group_code: string; group_name: string; items: Array<Record<string, unknown>> }>();
    for (const it of items) {
      const code = groupCodeOf(it.group_code, it.item_code);
      const name = MX_SERVICE_GROUPS.find((g) => g.code === code)?.name ?? (str(it.group_name) || 'Khác');
      if (!map.has(code)) map.set(code, { group_code: code, group_name: name, items: [] });
      const qty = parseLooseNumber(it.qty) || 1;
      const hrs = parseLooseNumber(it.planned_hours ?? it.hours_norm) || 0;
      map.get(code)!.items.push({
        uid: str(it.uid),
        item_code: str(it.item_code),
        title: str(it.title) || str(it.item_code),
        qty,
        planned_hours: hrs * qty,
        assignee_name: str(it.assignee_name),
        deadline: ymd(it.deadline),
        acceptance: str(it.acceptance),
        notes: str(it.notes),
      });
    }
    const order = MX_SERVICE_GROUPS.map((g) => g.code);
    return [...map.values()].sort((a, b) => {
      const ia = order.indexOf(a.group_code);
      const ib = order.indexOf(b.group_code);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  }

  /* Items: 04 content · 05 media · 07 ads · 08 CRM */
  async items(leadId: number): Promise<MxItem[]> {
    const rows = await this.pg.q(
      `SELECT i.*, COALESCE(s.name, '') AS assignee_name
         FROM crm_mx_items i
         LEFT JOIN crm_staff s ON s.id = i.assignee_staff_id
        WHERE i.lead_id = $1
        ORDER BY i.kind, i.sort_order, i.id`,
      [leadId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      kind: str(r.kind) as MxItemKind,
      code: str(r.code),
      title: str(r.title),
      group_code: r.group_code ? str(r.group_code) : null,
      task_id: r.task_id != null ? Number(r.task_id) : null,
      assignee_staff_id: r.assignee_staff_id != null ? Number(r.assignee_staff_id) : null,
      assignee_name: str(r.assignee_name),
      channel: str(r.channel),
      format: str(r.format),
      status: str(r.status),
      status_label: MX_ITEM_STATUS_LABELS[str(r.status)] ?? str(r.status),
      due_date: ymd(r.due_date),
      handoff_date: ymd(r.handoff_date),
      publish_at: iso(r.publish_at),
      cost_vnd: money(r.cost_vnd),
      notes: str(r.notes),
      data: asRecord(r.data_json),
      brief: asRecord(r.brief_json),
      updated_at: iso(r.updated_at),
    }));
  }

  private async requireActive(leadId: number) {
    const ws = await this.pg.one(`SELECT * FROM crm_mx_workspaces WHERE lead_id = $1`, [leadId]);
    if (!ws) throw new BadRequestException({ error: 'Lead chưa được bấm Triển Khai.' });
    return ws;
  }

  private assertEdit(actor: MxActor) {
    if (!actor.canEdit) throw new ForbiddenException({ error: 'Không có quyền chỉnh sửa Triển khai.' });
  }

  /** A client task_id is stored only when that task belongs to this lead. */
  private async assertLeadTask(leadId: number, taskId: unknown) {
    if (taskId == null || taskId === '') return;
    const id = Number(taskId);
    if (!(id > 0)) return;
    const row = await this.pg.one(
      `SELECT 1 FROM crm_impl_tasks t JOIN crm_impl_projects p ON p.id = t.project_id WHERE t.id = $1 AND p.lead_id = $2`,
      [id, leadId],
    );
    if (!row) throw new BadRequestException({ error: 'Việc không thuộc dự án này' });
  }

  /**
   * People who still own an open task on this lead but are no longer in the active workload list.
   * Hours are this lead's tasks only. loadStaffWorkload itself is unchanged.
   */
  private async inactiveTeamRows(
    staffIds: number[],
    tasks: MxTask[],
    items: Array<{ assignee_staff_id?: number | null }>,
    leaderId: number | null,
  ) {
    const rows = await this.pg.q<{ id: string; name: string; active: unknown; pos_code: string; pos_name: string }>(
      `SELECT s.id, s.name, s.active,
              COALESCE(p.code, '') AS pos_code,
              COALESCE(p.name, s.job_title, '') AS pos_name
         FROM crm_staff s
         LEFT JOIN crm_positions p ON p.id = s.position_id
        WHERE s.id = ANY($1::bigint[])`,
      [staffIds],
    );
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    return staffIds.flatMap((id) => {
      const row = byId.get(id);
      if (row && staffIsActive(row.active)) return [];
      const mine = tasks.filter((t) => t.assignee_staff_id === id);
      const open = mine.filter((t) => !isClosedTaskStatus(t.status));
      const name = str(row?.name) || mine.find((t) => str(t.assignee_name))?.assignee_name || 'Nhân sự';
      return [
        {
          staff_id: id,
          name,
          position_code: str(row?.pos_code),
          position_name: str(row?.pos_name),
          open_tasks: open.length,
          open_hours: sumPlannedHours(open),
          overdue_tasks: open.filter((t) => t.sla_code === 'qua_han').length,
          project_count: mine.length ? 1 : 0,
          reserved_items: 0,
          reserved_hours: 0,
          status: 'ranh' as const,
          status_label: '',
          inactive: true,
          project_tasks: mine.length,
          project_open: open.length,
          project_hours: sumPlannedHours(mine),
          project_items: items.filter((item) => item.assignee_staff_id === id).length,
          is_leader: leaderId === id,
        },
      ];
    });
  }

  private itemFields(body: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    if ('title' in body) out.title = cleanText(body.title, 300);
    if ('group_code' in body) out.group_code = cleanText(body.group_code, 20) || null;
    if ('task_id' in body) out.task_id = Number(body.task_id) > 0 ? Number(body.task_id) : null;
    if ('assignee_staff_id' in body) out.assignee_staff_id = Number(body.assignee_staff_id) > 0 ? Number(body.assignee_staff_id) : null;
    if ('channel' in body) out.channel = cleanText(body.channel, 120);
    if ('format' in body) out.format = cleanText(body.format, 120);
    if ('status' in body) {
      const s = cleanText(body.status, 30);
      if (s && !MX_ITEM_STATUS_LABELS[s]) throw new BadRequestException({ error: 'Trạng thái không hợp lệ' });
      if (s) out.status = s;
    }
    if ('due_date' in body) out.due_date = cleanDate(body.due_date);
    if ('handoff_date' in body) out.handoff_date = cleanDate(body.handoff_date);
    if ('publish_at' in body) out.publish_at = cleanTs(body.publish_at);
    if ('cost_vnd' in body) out.cost_vnd = Math.max(0, money(parseLooseNumber(body.cost_vnd)));
    if ('notes' in body) out.notes = cleanText(body.notes, 4000);
    return out;
  }

  private cleanData(kind: MxItemKind, data: Record<string, unknown>) {
    const pick = (keys: string[], numeric: string[] = []) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (!(k in data)) continue;
        if (numeric.includes(k)) {
          const n = parseLooseNumber(data[k]);
          out[k] = n == null ? null : n;
        } else out[k] = cleanText(data[k], 2000);
      }
      return out;
    };
    if (kind === 'content') return pick(['pillar', 'hook', 'topic_id', 'source']);
    if (kind === 'media') return pick(['stage', 'shoot_at', 'edit_at', 'ratio', 'source']);
    if (kind === 'ads') {
      return pick(
        ['objective', 'start_date', 'end_date', 'budget_vnd', 'spend_vnd', 'leads', 'kpi_note', 'source'],
        ['budget_vnd', 'spend_vnd', 'leads'],
      );
    }
    return pick(
      ['period', 'source_channel', 'target', 'actual', 'qualified', 'converted', 'source', 'funnel_key'],
      ['target', 'actual', 'qualified', 'converted'],
    );
  }

  private cleanBrief(brief: Record<string, unknown>) {
    const out: Record<string, Record<string, string>> = {};
    for (const [group, value] of Object.entries(brief)) {
      if (!/^[a-z_]{1,30}$/.test(group)) continue;
      out[group] = {};
      for (const [k, v] of Object.entries(asRecord(value))) {
        if (!/^[a-z_]{1,40}$/.test(k)) continue;
        out[group][k] = cleanText(v, 4000);
      }
    }
    return out;
  }

  async createItem(leadId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    await this.requireActive(leadId);
    const kind = String(body.kind ?? '') as MxItemKind;
    if (!(MX_ITEM_KINDS as readonly string[]).includes(kind)) throw new BadRequestException({ error: 'Loại hạng mục không hợp lệ' });
    const fields = this.itemFields(body);
    fields.assignee_staff_id = assigneeForNewItem(body);
    if (fields.task_id != null) await this.assertLeadTask(leadId, fields.task_id);
    if (!str(fields.title)) throw new BadRequestException({ error: 'Nhập tên công việc / hạng mục' });
    const codes = (await this.pg.q<{ code: string }>(`SELECT code FROM crm_mx_items WHERE lead_id = $1`, [leadId])).map((r) => r.code);
    const code = nextItemCode(kind, codes);
    const data = this.cleanData(kind, asRecord(body.data));
    const defaultGroup = kind === 'ads' ? 'ADS' : kind === 'crm' ? 'CRM' : 'CS';
    await this.pg.q(
      `INSERT INTO crm_mx_items
         (lead_id, kind, code, title, group_code, task_id, assignee_staff_id, channel, format, status,
          due_date, handoff_date, publish_at, cost_vnd, notes, data_json, sort_order, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12::date,$13::timestamptz,$14,$15,$16::jsonb,
               (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM crm_mx_items WHERE lead_id = $1 AND kind = $2), $17)`,
      [
        leadId,
        kind,
        code,
        fields.title,
        fields.group_code ?? defaultGroup,
        fields.task_id ?? null,
        fields.assignee_staff_id ?? null,
        fields.channel ?? '',
        fields.format ?? '',
        fields.status ?? 'planned',
        fields.due_date ?? null,
        fields.handoff_date ?? null,
        fields.publish_at ?? null,
        fields.cost_vnd ?? 0,
        fields.notes ?? '',
        JSON.stringify(data),
        actor.email,
      ],
    );
    return this.bundle(leadId, actor);
  }

  async patchItem(itemId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    const assigneeErr = itemAssigneePatchError(body);
    if (assigneeErr) throw new BadRequestException({ error: assigneeErr });
    const row = await this.pg.one(`SELECT * FROM crm_mx_items WHERE id = $1`, [itemId]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy hạng mục' });
    const leadId = Number(row.lead_id);
    const kind = str(row.kind) as MxItemKind;
    const currentData = asRecord(row.data_json);
    const source = str(currentData.source);
    const sourced = source === 'mp04' || source === 'mp05' || source === 'mp06' || source === 'mp07' || source === 'quote' || source === 'production';
    const fields = this.itemFields(body);
    delete fields.assignee_staff_id;
    if (fields.task_id != null) await this.assertLeadTask(leadId, fields.task_id);
    if (sourced) {
      delete fields.title;
      delete fields.channel;
      if (source === 'mp04' || source === 'mp07' || source === 'production') delete fields.format;
    }
    if ('due_date' in body) {
      const tasks = await this.tasksForLead(leadId);
      const staffing = applyItemStaffing(
        {
          kind,
          code: str(row.code),
          title: str(row.title),
          group_code: row.group_code ? str(row.group_code) : null,
          task_id: row.task_id != null ? Number(row.task_id) : null,
        },
        tasks,
      ).staffing;
      const dueErr = itemDuePatchError(staffing.due_locked);
      if (dueErr) throw new BadRequestException({ error: dueErr });
    }
    if ('publish_at' in fields && (kind === 'content' || kind === 'media')) {
      const sources = await this.loadActualSources(leadId, []);
      const pub = overlayPublish(
        { title: str(row.title), channel: str(row.channel), publishAt: iso(row.publish_at) },
        sources.calendar,
      );
      const err = publishPatchError(!pub.fallback);
      if (err) throw new BadRequestException({ error: err });
    }
    const sets: string[] = [];
    const params: unknown[] = [itemId];
    const cast: Record<string, string> = { due_date: '::date', handoff_date: '::date', publish_at: '::timestamptz' };
    for (const [k, v] of Object.entries(fields)) {
      params.push(v);
      sets.push(`${k} = $${params.length}${cast[k] ?? ''}`);
    }
    if (body.data && typeof body.data === 'object') {
      const incoming = this.cleanData(kind, asRecord(body.data));
      if (source === 'mp05' || source === 'quote') {
        delete incoming.budget_vnd;
        delete incoming.objective;
        delete incoming.source;
      }
      if (source === 'mp04') {
        delete incoming.pillar;
        delete incoming.hook;
        delete incoming.topic_id;
        delete incoming.source;
      }
      if (source === 'mp06') {
        delete incoming.target;
        delete incoming.funnel_key;
        delete incoming.source;
      }
      if (source === 'mp07' || source === 'production') delete incoming.source;
      const merged = { ...currentData, ...incoming };
      if (kind === 'ads' && ('spend_vnd' in incoming || 'leads' in incoming)) {
        const sources = await this.loadActualSources(leadId, []);
        const overlay = overlayAdsRows(
          [
            {
              id: itemId,
              title: str(row.title),
              channel: str(row.channel),
              externalId: str(currentData.external_campaign_id),
              typedSpend: parseLooseNumber(currentData.spend_vnd),
              typedLeads: parseLooseNumber(currentData.leads),
            },
          ],
          sources.campaigns,
        ).get(String(itemId));
        const synced = Boolean(overlay?.spend && !overlay.spend.fallback);
        if ('leads' in incoming) {
          const err = leadsPatchError(synced);
          if (err) throw new BadRequestException({ error: err });
        }
        if ('spend_vnd' in incoming) {
          const nextSpend = money(parseLooseNumber(merged.spend_vnd));
          const planned = money(parseLooseNumber(merged.budget_vnd));
          const previousSpend = money(parseLooseNumber(currentData.spend_vnd));
          const decision = spendPatchDecision({
            synced,
            nextSpend,
            planned,
            previousSpend,
            confirmed: body.confirm_overspend === true,
          });
          if (decision.error) throw new BadRequestException({ error: decision.error });
          if (decision.needsConfirm) {
            throw new BadRequestException({
              error: `Đã chi vượt ngân sách kế hoạch (${planned.toLocaleString('vi-VN')} đ). Xác nhận để lưu.`,
              code: 'CONFIRM_OVERSPEND',
            });
          }
        }
      }
      if (kind === 'crm' && ('actual' in incoming || 'converted' in incoming)) {
        const sources = await this.loadActualSources(leadId, []);
        const funnel = overlayFunnelRow({
          title: str(row.title),
          funnelKey: str(currentData.funnel_key),
          channel: str(row.channel) || str(currentData.source_channel),
          storedActual: parseLooseNumber(currentData.actual),
          storedConverted: parseLooseNumber(currentData.converted),
          campaigns: sources.campaigns,
          childLeads: sources.childLeads,
        });
        if ('actual' in incoming) {
          const err = crmPatchError(!funnel.actual.fallback);
          if (err) throw new BadRequestException({ error: err });
        }
        if ('converted' in incoming) {
          const err = crmPatchError(!funnel.converted.fallback);
          if (err) throw new BadRequestException({ error: err });
        }
      }
      params.push(JSON.stringify(merged));
      sets.push(`data_json = $${params.length}::jsonb`);
    }
    if (body.brief && typeof body.brief === 'object') {
      params.push(JSON.stringify(this.cleanBrief(asRecord(body.brief))));
      sets.push(`brief_json = $${params.length}::jsonb`);
    }
    if (sets.length) {
      await this.pg.q(`UPDATE crm_mx_items SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
    }
    return this.bundle(leadId, actor);
  }

  async deleteItem(itemId: number, actor: MxActor) {
    this.assertEdit(actor);
    const row = await this.pg.one(`SELECT lead_id FROM crm_mx_items WHERE id = $1`, [itemId]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy hạng mục' });
    const used = await this.pg.one(`SELECT 1 FROM crm_mx_submissions WHERE item_id = $1 LIMIT 1`, [itemId]);
    if (used) throw new BadRequestException({ error: 'Hạng mục đã có bản nộp duyệt, không thể xóa.' });
    await this.pg.q(`DELETE FROM crm_mx_items WHERE id = $1`, [itemId]);
    return this.bundle(Number(row.lead_id), actor);
  }

  /* 09 Approval Center — versioned submissions, never overwrite */
  async submissions(leadId: number) {
    const rows = await this.pg.q(
      `SELECT s.*, COALESCE(i.title, t.title, '') AS item_title, i.kind AS item_kind
         FROM crm_mx_submissions s
         LEFT JOIN crm_mx_items i ON i.id = s.item_id
         LEFT JOIN crm_impl_tasks t ON t.id = s.task_id
        WHERE s.lead_id = $1
        ORDER BY CASE WHEN s.status = 'pending' THEN 0 ELSE 1 END, s.submitted_at DESC, s.id DESC`,
      [leadId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      item_id: r.item_id != null ? Number(r.item_id) : null,
      task_id: r.task_id != null ? Number(r.task_id) : null,
      item_kind: r.item_kind ? str(r.item_kind) : null,
      item_title: str(r.item_title),
      deliverable_code: str(r.deliverable_code),
      version: Number(r.version) || 1,
      file_name: str(r.file_name),
      file_url: str(r.file_url),
      has_file: Boolean(str(r.storage_path)),
      byte_size: Number(r.byte_size) || 0,
      note: str(r.note),
      status: str(r.status),
      status_label: str(r.status) === 'approved' ? 'Đã duyệt' : str(r.status) === 'returned' ? 'Trả sửa' : 'Chờ duyệt',
      submitted_by: str(r.submitted_by),
      submitted_at: iso(r.submitted_at),
      reviewed_by: str(r.reviewed_by),
      reviewed_at: iso(r.reviewed_at),
      review_note: str(r.review_note),
    }));
  }

  async createSubmission(leadId: number, body: Record<string, unknown>, file: Express.Multer.File | undefined, actor: MxActor) {
    this.assertEdit(actor);
    await this.requireActive(leadId);
    const itemId = Number(body.item_id) > 0 ? Number(body.item_id) : null;
    const taskId = Number(body.task_id) > 0 ? Number(body.task_id) : null;
    let code = cleanText(body.deliverable_code, 60).toUpperCase();
    if (itemId) {
      const item = await this.pg.one(`SELECT code, lead_id FROM crm_mx_items WHERE id = $1`, [itemId]);
      if (!item || Number(item.lead_id) !== leadId) throw new BadRequestException({ error: 'Hạng mục không thuộc Lead này' });
      code = str(item.code);
    } else if (taskId) {
      const t = await this.pg.one(
        `SELECT 1 FROM crm_impl_tasks t JOIN crm_impl_projects p ON p.id = t.project_id WHERE t.id = $1 AND p.lead_id = $2`,
        [taskId, leadId],
      );
      if (!t) throw new BadRequestException({ error: 'Việc không thuộc dự án này' });
      code = `T-${String(taskId).padStart(4, '0')}`;
    }
    if (!code) throw new BadRequestException({ error: 'Chọn sản phẩm / Deliverable ID cần nộp' });
    const url = cleanText(body.file_url, 1000);
    if (!file && !url) throw new BadRequestException({ error: 'Đính kèm file hoặc dán link sản phẩm' });
    if (url && !/^https?:\/\//i.test(url)) throw new BadRequestException({ error: 'Link phải bắt đầu bằng http(s)://' });
    if (file && file.size > MX_FILE_MAX) throw new BadRequestException({ error: 'File tối đa 50 MB' });
    const ver = await this.pg.one<{ v: number }>(
      `SELECT COALESCE(MAX(version), 0)::int AS v FROM crm_mx_submissions WHERE lead_id = $1 AND deliverable_code = $2`,
      [leadId, code],
    );
    const version = Number(ver?.v ?? 0) + 1;
    let storage = '';
    let fileName = '';
    if (file) {
      fileName = safeName(file.originalname);
      const folder = code.replace(/[^A-Z0-9_-]/gi, '_');
      mkdirSync(path.join(dataRoot(), String(leadId), folder), { recursive: true });
      storage = path.join(String(leadId), folder, `v${version}-${Date.now()}-${fileName}`);
      writeFileSync(path.join(dataRoot(), storage), file.buffer);
    } else {
      fileName = (url.split('?')[0].split('/').filter(Boolean).pop() ?? 'link').slice(0, 200);
    }
    await this.pg.tx(async (client) => {
      await client.query(
        `INSERT INTO crm_mx_submissions
           (lead_id, item_id, task_id, deliverable_code, version, file_name, file_url, storage_path, byte_size, mime_type, note, submitted_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          leadId,
          itemId,
          taskId,
          code,
          version,
          fileName,
          url,
          storage,
          file ? file.size : 0,
          file ? String(file.mimetype ?? '') : '',
          cleanText(body.note, 4000),
          actor.email,
        ],
      );
      if (itemId) await client.query(`UPDATE crm_mx_items SET status = 'submitted', updated_at = NOW() WHERE id = $1`, [itemId]);
      if (taskId) {
        await client.query(
          `UPDATE crm_impl_tasks SET status = 'CHO_NGHIEM_THU', updated_at = NOW()
            WHERE id = $1 AND status IN ('CHO_NHAN', 'DANG_THUC_HIEN', 'CAN_SUA')`,
          [taskId],
        );
      }
    });
    await this.notifyLeader(leadId, {
      kind: 'mx_submission',
      title: 'Có sản phẩm chờ duyệt',
      body: `${code} v${version} — mở Trung tâm phê duyệt để duyệt hoặc trả sửa.`,
    });
    return this.bundle(leadId, actor);
  }

  async reviewSubmission(id: number, body: Record<string, unknown>, actor: MxActor) {
    const row = await this.pg.one(`SELECT * FROM crm_mx_submissions WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy bản nộp' });
    const leadId = Number(row.lead_id);
    const ctx = await this.loadContext(leadId);
    if (!this.viewer(actor, ctx.project).can_review) {
      throw new ForbiddenException({ error: 'Chỉ Marketing Leader được duyệt sản phẩm.' });
    }
    if (str(row.status) !== 'pending') throw new BadRequestException({ error: 'Bản nộp đã được xử lý.' });
    const decision = String(body.decision ?? '');
    const note = cleanText(body.note, 4000);
    if (decision !== 'approve' && decision !== 'return') throw new BadRequestException({ error: 'Quyết định không hợp lệ' });
    if (decision === 'return' && !note) throw new BadRequestException({ error: 'Nhập lý do trả sửa (bắt buộc).' });
    await this.pg.tx(async (client) => {
      await client.query(
        `UPDATE crm_mx_submissions SET status = $2, reviewed_by = $3, reviewed_at = NOW(), review_note = $4 WHERE id = $1`,
        [id, decision === 'approve' ? 'approved' : 'returned', actor.email, note],
      );
      if (row.item_id != null) {
        await client.query(`UPDATE crm_mx_items SET status = $2, updated_at = NOW() WHERE id = $1`, [
          row.item_id,
          decision === 'approve' ? 'approved' : 'returned',
        ]);
      }
      if (row.task_id != null) {
        if (decision === 'approve') {
          await client.query(
            `UPDATE crm_impl_tasks SET status = 'HOAN_THANH', completed_at = COALESCE(completed_at, NOW()), updated_at = NOW() WHERE id = $1`,
            [row.task_id],
          );
        } else {
          await client.query(`UPDATE crm_impl_tasks SET status = 'CAN_SUA', updated_at = NOW() WHERE id = $1`, [row.task_id]);
        }
      }
    });
    return this.bundle(leadId, actor);
  }

  async streamSubmissionFile(id: number, res: Response, forceDownload = false) {
    const row = await this.pg.one(`SELECT * FROM crm_mx_submissions WHERE id = $1`, [id]);
    if (!row || !str(row.storage_path)) throw new NotFoundException({ error: 'Không có file' });
    const root = dataRoot();
    const abs = path.resolve(root, str(row.storage_path));
    if (!abs.startsWith(root) || !existsSync(abs)) throw new NotFoundException({ error: 'Không tìm thấy file' });
    const filename = (str(row.file_name) || 'file').replace(/["\r\n]/g, '') || 'file';
    const mime = str(row.mime_type) || 'application/octet-stream';
    if (!forceDownload && isMarkdownFile(mime, filename)) {
      const md = readFileSync(abs, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline');
      res.send(renderMarkdownHtml(md, filename, '?download=1'));
      return;
    }
    const disposition = forceDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Type', ensureUtf8Mime(mime, filename));
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`);
    createReadStream(abs).pipe(res);
  }

  /* Exception requests (deadline / staff) → CEO */
  async exceptions(leadId: number) {
    const rows = await this.pg.q(
      `SELECT e.*, COALESCE(t.title, '') AS task_title
         FROM crm_mx_exceptions e
         LEFT JOIN crm_impl_tasks t ON t.id = e.task_id
        WHERE e.lead_id = $1
        ORDER BY CASE WHEN e.status = 'pending' THEN 0 ELSE 1 END, e.id DESC`,
      [leadId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      task_id: r.task_id != null ? Number(r.task_id) : null,
      task_code: r.task_id != null ? `T-${String(r.task_id).padStart(4, '0')}` : str(r.item_code),
      task_title: str(r.task_title),
      kind: str(r.kind),
      kind_label: str(r.kind) === 'deadline' ? 'Đổi deadline' : 'Đổi nhân sự',
      current_value: str(r.current_value),
      requested_value: str(r.requested_value),
      reason: str(r.reason),
      status: str(r.status),
      status_label: str(r.status) === 'approved' ? 'CEO đã duyệt' : str(r.status) === 'rejected' ? 'CEO từ chối' : 'Chờ CEO duyệt',
      requested_by: str(r.requested_by),
      requested_at: iso(r.requested_at),
      decided_by: str(r.decided_by),
      decided_at: iso(r.decided_at),
      decision_note: str(r.decision_note),
    }));
  }

  async createException(leadId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    await this.requireActive(leadId);
    const taskId = Number(body.task_id);
    if (!(taskId > 0)) throw new BadRequestException({ error: 'Chọn việc cần điều chỉnh' });
    const task = await this.pg.one(
      `SELECT t.*, COALESCE(s.name, '') AS assignee_name FROM crm_impl_tasks t
         LEFT JOIN crm_staff s ON s.id = t.assignee_staff_id
         JOIN crm_impl_projects p ON p.id = t.project_id
        WHERE t.id = $1 AND p.lead_id = $2`,
      [taskId, leadId],
    );
    if (!task) throw new BadRequestException({ error: 'Việc không thuộc dự án này' });
    if (isClosedTaskStatus(str(task.status))) throw new BadRequestException({ error: EXCEPTION_CLOSED_ERROR });
    const kind = String(body.kind ?? '');
    const reason = cleanText(body.reason, 4000);
    if (!reason) throw new BadRequestException({ error: 'Nhập lý do điều chỉnh' });
    let current = '';
    let requested = '';
    let staffId: number | null = null;
    let deadline: string | null = null;
    if (kind === 'deadline') {
      deadline = cleanDate(body.requested_deadline);
      if (!deadline) throw new BadRequestException({ error: 'Chọn deadline mới' });
      if (!isRealCalendarDate(deadline)) throw new BadRequestException({ error: 'Ngày hạn không hợp lệ.' });
      current = ymd(task.deadline) ?? '—';
      requested = deadline;
    } else if (kind === 'staff') {
      staffId = Number(body.requested_staff_id) > 0 ? Number(body.requested_staff_id) : null;
      const staff = staffId
        ? await this.pg.one<{ name: string; active: unknown }>(`SELECT name, active FROM crm_staff WHERE id = $1`, [staffId])
        : null;
      const staffErr = exceptionStaffError({
        requestedId: staffId,
        currentId: task.assignee_staff_id != null ? Number(task.assignee_staff_id) : null,
        exists: Boolean(staff),
        active: staffIsActive(staff?.active),
      });
      if (staffErr) throw new BadRequestException({ error: staffErr });
      current = str(task.assignee_name) || '—';
      requested = str(staff?.name) || 'Nhân sự';
    } else {
      throw new BadRequestException({ error: 'Loại yêu cầu không hợp lệ' });
    }
    const pending = await this.pg.one(
      `SELECT 1 FROM crm_mx_exceptions WHERE lead_id = $1 AND task_id = $2 AND kind = $3 AND status = 'pending' LIMIT 1`,
      [leadId, taskId, kind],
    );
    if (pending) throw new BadRequestException({ error: EXCEPTION_PENDING_ERROR });
    await this.pg.q(
      `INSERT INTO crm_mx_exceptions (lead_id, task_id, kind, current_value, requested_value, requested_staff_id, requested_deadline, reason, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9)`,
      [leadId, taskId, kind, current, requested, staffId, deadline, reason, actor.email],
    );
    await this.mp.notifyByPositionCodes(['ceo'], {
      kind: 'mx_exception',
      title: 'Yêu cầu điều chỉnh Triển khai chờ CEO duyệt',
      body: `T-${String(taskId).padStart(4, '0')} · ${kind === 'deadline' ? 'Đổi deadline' : 'Đổi nhân sự'}: ${current} → ${requested}. Lý do: ${reason}`.slice(0, 2000),
      link_href: `/crm/leads/${leadId}/execution?tab=approvals`,
      meta: { lead_id: leadId, task_id: taskId },
    });
    return this.bundle(leadId, actor);
  }

  async decideException(id: number, body: Record<string, unknown>, actor: MxActor) {
    if (!(isCeo(actor) || isSuper(actor))) throw new ForbiddenException({ error: 'Chỉ CEO được duyệt ngoại lệ.' });
    const row = await this.pg.one(`SELECT * FROM crm_mx_exceptions WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy yêu cầu' });
    if (str(row.status) !== 'pending') throw new BadRequestException({ error: 'Yêu cầu đã được xử lý.' });
    const decision = String(body.decision ?? '');
    const note = cleanText(body.note, 4000);
    if (decision !== 'approve' && decision !== 'reject') throw new BadRequestException({ error: 'Quyết định không hợp lệ' });
    if (decision === 'reject' && !note) throw new BadRequestException({ error: 'Nhập lý do từ chối.' });
    const leadId = Number(row.lead_id);
    const notice = await this.pg.tx(async (client) => {
      let reassign: { taskId: number; title: string; nextId: number; prevId: number | null } | null = null;
      if (decision === 'approve' && row.task_id != null) {
        const taskRes = await client.query(
          `SELECT t.id, t.status, t.assignee_staff_id, t.title
             FROM crm_impl_tasks t
             JOIN crm_impl_projects p ON p.id = t.project_id
            WHERE t.id = $1 AND p.lead_id = $2`,
          [row.task_id, leadId],
        );
        const task = taskRes.rows[0] as { id: string; status: string; assignee_staff_id: string | null; title: string } | undefined;
        if (!task) throw new BadRequestException({ error: 'Việc không thuộc dự án này' });
        if (isClosedTaskStatus(str(task.status))) throw new BadRequestException({ error: EXCEPTION_CLOSED_ERROR });
        if (str(row.kind) === 'deadline' && row.requested_deadline) {
          const updated = await client.query(
            `UPDATE crm_impl_tasks
                SET deadline = $2::date, scheduled_due_at = NULL, due_overridden = TRUE, updated_at = NOW()
              WHERE id = $1 AND status NOT IN ('HOAN_THANH', 'HUY')`,
            [row.task_id, ymd(row.requested_deadline)],
          );
          if (!updated.rowCount) throw new BadRequestException({ error: EXCEPTION_CLOSED_ERROR });
        }
        if (str(row.kind) === 'staff' && row.requested_staff_id != null) {
          const nextId = Number(row.requested_staff_id);
          const staffRes = await client.query(`SELECT id, active FROM crm_staff WHERE id = $1`, [nextId]);
          const staff = staffRes.rows[0] as { id: string; active: unknown } | undefined;
          const staffErr = exceptionStaffError({
            requestedId: nextId,
            currentId: null,
            exists: Boolean(staff),
            active: staffIsActive(staff?.active),
          });
          if (staffErr) throw new BadRequestException({ error: staffErr });
          const prevId = task.assignee_staff_id != null ? Number(task.assignee_staff_id) : null;
          if (prevId !== nextId && !isClosedTaskStatus(str(task.status))) {
            const next = statusAfterAssigneeChange(new Date());
            const updated = await client.query(
              `UPDATE crm_impl_tasks
                  SET assignee_staff_id = $2,
                      status = $3,
                      accepted_at = NULL,
                      accept_due_at = $4,
                      accept_overdue_warned_at = NULL,
                      updated_at = NOW()
                WHERE id = $1 AND status NOT IN ('HOAN_THANH', 'HUY')`,
              [row.task_id, nextId, next.status, next.accept_due_at.toISOString()],
            );
            if (!updated.rowCount) throw new BadRequestException({ error: EXCEPTION_CLOSED_ERROR });
            reassign = { taskId: Number(row.task_id), title: str(task.title), nextId, prevId: prevId && prevId > 0 ? prevId : null };
          }
        }
      }
      await client.query(
        `UPDATE crm_mx_exceptions SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4 WHERE id = $1`,
        [id, decision === 'approve' ? 'approved' : 'rejected', actor.email, note],
      );
      return reassign;
    });
    if (notice) {
      const link = `/crm/leads/${leadId}/execution?tab=work`;
      const meta = { lead_id: leadId, task_id: notice.taskId };
      await this.mp.notifyStaffIds([notice.nextId], {
        kind: 'impl_task_assigned',
        title: 'Việc được giao lại',
        body: notice.title,
        link_href: link,
        meta,
      });
      if (notice.prevId && notice.prevId !== notice.nextId) {
        await this.mp.notifyStaffIds([notice.prevId], {
          kind: 'impl_task_assigned',
          title: 'Việc đã được giao cho người khác',
          body: notice.title,
          link_href: link,
          meta,
        });
      }
    }
    return this.bundle(leadId, actor);
  }

  /* Task accept / status / progress */
  async patchTask(taskId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    const task = await this.pg.one(
      `SELECT t.*, p.lead_id FROM crm_impl_tasks t JOIN crm_impl_projects p ON p.id = t.project_id WHERE t.id = $1`,
      [taskId],
    );
    if (!task) throw new NotFoundException({ error: 'Không tìm thấy việc' });
    const planErr = taskPlanPatchError(body);
    if (planErr) throw new BadRequestException({ error: planErr });
    const leadId = Number(task.lead_id);
    await this.requireActive(leadId);
    const sets: string[] = [];
    const params: unknown[] = [taskId];
    if (body.accept === true && str(task.status) === 'CHO_NHAN') {
      sets.push(`status = 'DANG_THUC_HIEN'`, `accepted_at = COALESCE(accepted_at, NOW())`);
    } else if (typeof body.status === 'string') {
      const allowed = ['CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA', 'HOAN_THANH'];
      if (!allowed.includes(body.status)) throw new BadRequestException({ error: 'Trạng thái không hợp lệ' });
      const project = await this.pg.one(`SELECT marketing_leader_id FROM crm_impl_projects WHERE lead_id = $1`, [leadId]);
      const statusErr = taskStatusPatchError(str(task.status), body.status, this.viewer(actor, project).can_review);
      if (statusErr) throw new ForbiddenException({ error: statusErr });
      params.push(body.status);
      sets.push(`status = $${params.length}`);
      if (body.status === 'HOAN_THANH') sets.push(`completed_at = COALESCE(completed_at, NOW())`);
      if (body.status === 'DANG_THUC_HIEN') sets.push(`accepted_at = COALESCE(accepted_at, NOW())`);
    }
    if ('actual_hours' in body) {
      const logs = await this.quiet(
        () => this.pg.one<{ n: number }>(`SELECT COUNT(*)::int AS n FROM crm_impl_task_logs WHERE task_id = $1 AND log_type = 'hours'`, [taskId]),
        null,
      );
      const err = hoursPatchError(Number(logs?.n) > 0);
      if (err) throw new BadRequestException({ error: err });
      const h = parseLooseNumber(body.actual_hours);
      params.push(h == null ? null : Math.max(0, h));
      sets.push(`actual_hours = $${params.length}`);
    }
    if ('blocker' in body) {
      params.push(cleanText(body.blocker, 2000));
      sets.push(`blocker = $${params.length}`);
    }
    if (sets.length) {
      await this.pg.q(`UPDATE crm_impl_tasks SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
      const nextTaskStatus =
        body.accept === true && str(task.status) === 'CHO_NHAN'
          ? 'DANG_THUC_HIEN'
          : typeof body.status === 'string'
            ? body.status
            : null;
      if (nextTaskStatus) {
        const linked = await this.pg.q<{ id: number; status: string }>(
          `SELECT id, status FROM crm_mx_items WHERE lead_id = $1 AND task_id = $2`,
          [leadId, taskId],
        );
        for (const item of linked) {
          const nextItemStatus = deriveItemStatus({ currentStatus: item.status, taskStatus: nextTaskStatus });
          if (nextItemStatus !== item.status) {
            await this.pg.q(`UPDATE crm_mx_items SET status = $2, updated_at = NOW() WHERE id = $1`, [item.id, nextItemStatus]);
          }
        }
      }
    }
    return this.bundle(leadId, actor);
  }

  /* 10 Budget: contract cap · MP 05/08 plan · Ads spend (07) · recorded spend */
  async budget(ctx: MxCtx, itemsIn?: MxItem[]) {
    const leadId = Number(ctx.lead.id);
    const items = itemsIn ?? (ctx.ws ? await this.items(leadId) : []);
    const entryRows = ctx.ws
      ? await this.pg.q(`SELECT * FROM crm_mx_budget_entries WHERE lead_id = $1 ORDER BY spent_on DESC NULLS LAST, id DESC`, [leadId])
      : [];
    const catLabel: Record<string, string> = { ads: 'Quảng cáo', production: 'Sản xuất', outsource: 'Thuê ngoài', other: 'Khác' };
    const entries = entryRows.map((r) => ({
      id: Number(r.id),
      category: str(r.category),
      category_label: catLabel[str(r.category)] ?? 'Khác',
      channel: str(r.channel),
      amount_vnd: money(r.amount_vnd),
      spent_on: ymd(r.spent_on),
      note: str(r.note),
      created_by: str(r.created_by),
    }));
    const media = asRecord(ctx.sections?.media?.content);
    const budgetRows = asRows(media.monthly_budget_rows).length ? asRows(media.monthly_budget_rows) : asRows(media.monthly_budgets);
    const productionLines = items
      .filter((i) => (i.kind === 'content' || i.kind === 'media') && i.cost_vnd > 0)
      .map((i) => ({ code: i.code, title: i.title, kind: i.kind, planned_vnd: i.cost_vnd }));
    const cap = ctx.contract && money(ctx.contract.amount_vnd) > 0 ? money(ctx.contract.amount_vnd) : null;
    const adsItems = items.filter((i) => i.kind === 'ads');
    const rolled = summarizeExecutionMoney({
      mpRows: budgetRows,
      ads: adsItems.map((i) => ({
        channel: i.channel,
        title: i.title,
        budget_vnd: i.data.budget_vnd,
        spend_vnd: effectiveSpend(
          i.actuals?.spend && !i.actuals.spend.fallback && typeof i.actuals.spend.value === 'number' ? i.actuals.spend.value : null,
          parseLooseNumber(i.data.spend_vnd),
        ),
      })),
      nonAdsSpentVnd: entries.filter((e) => entryCountsTowardSpend(e.category)).reduce((s, e) => s + e.amount_vnd, 0),
      productionPlannedVnd: productionLines.reduce((s, i) => s + i.planned_vnd, 0),
      capVnd: cap,
    });
    const adsActual = budgetAdsActual(
      adsItems.map((i) => ({
        synced: i.actuals?.spend ?? null,
        typed: parseLooseNumber(i.data.spend_vnd),
      })),
    );
    return {
      contract_cap_vnd: cap,
      ...rolled,
      ads_spend_source: 'campaign_spend_vnd' as const,
      ads_actual: adsActual,
      by_channel: rolled.by_channel,
      production_lines: productionLines.filter((i) => i.kind !== 'media' || items.some((it) => it.kind === 'media')),
      entries,
      mp_budget: asRecord(ctx.sections?.budget?.content),
    };
  }

  async addBudgetEntry(leadId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    await this.requireActive(leadId);
    const amount = money(parseLooseNumber(body.amount_vnd));
    if (!(amount > 0)) throw new BadRequestException({ error: 'Nhập số tiền thực chi' });
    const category = ['production', 'outsource', 'other'].includes(String(body.category)) ? String(body.category) : '';
    if (!category) throw new BadRequestException({ error: 'Thực chi quảng cáo nhập trên chiến dịch (Đã chi).' });
    const ctx = await this.loadContext(leadId);
    const current = await this.budget(ctx);
    if (
      needsCapConfirm({
        nextTotalSpent: current.total_spent_vnd + amount,
        planned: current.total_planned_vnd,
        cap: current.contract_cap_vnd,
        confirmed: body.confirm_overspend === true,
      })
    ) {
      throw new BadRequestException({
        error: 'Khoản chi làm thực chi vượt kế hoạch hoặc giá trị hợp đồng. Xác nhận để lưu.',
        code: 'CONFIRM_OVERSPEND',
      });
    }
    await this.pg.q(
      `INSERT INTO crm_mx_budget_entries (lead_id, category, channel, amount_vnd, spent_on, note, created_by)
       VALUES ($1,$2,$3,$4,$5::date,$6,$7)`,
      [leadId, category, cleanText(body.channel, 120), amount, cleanDate(body.spent_on), cleanText(body.note, 2000), actor.email],
    );
    return this.bundle(leadId, actor);
  }

  async deleteBudgetEntry(id: number, actor: MxActor) {
    this.assertEdit(actor);
    const row = await this.pg.one(`SELECT lead_id FROM crm_mx_budget_entries WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy khoản chi' });
    await this.pg.q(`DELETE FROM crm_mx_budget_entries WHERE id = $1`, [id]);
    return this.bundle(Number(row.lead_id), actor);
  }

  /* 11 KPI: committed (locked, MP 09) + additional */
  async kpis(leadId: number) {
    const rows = await this.pg.q(
      `SELECT * FROM crm_mx_kpis WHERE lead_id = $1
        ORDER BY CASE WHEN source = 'mp' THEN 0 ELSE 1 END, mp_index NULLS LAST, id`,
      [leadId],
    );
    return rows.map((r) => {
      const target = r.target_num != null ? Number(r.target_num) : parseLooseNumber(r.target);
      const actual = r.actual_num != null ? Number(r.actual_num) : null;
      return {
        id: Number(r.id),
        source: str(r.source),
        locked: Boolean(r.locked),
        group_name: str(r.group_name),
        name: str(r.name),
        unit: str(r.unit),
        target: str(r.target),
        target_num: target,
        actual_num: actual,
        actual: manualActual(actual),
        achieved_pct: actual != null && target ? pct(actual, target) : null,
        period: str(r.period),
        note: str(r.note),
        updated_by: str(r.updated_by),
        updated_at: iso(r.updated_at),
      };
    });
  }

  async addKpi(leadId: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    await this.requireActive(leadId);
    const name = cleanText(body.name, 200);
    if (!name) throw new BadRequestException({ error: 'Nhập tên KPI' });
    const target = cleanText(body.target, 120);
    await this.pg.q(
      `INSERT INTO crm_mx_kpis (lead_id, source, group_name, name, unit, target, target_num, period, note, locked, updated_by)
       VALUES ($1,'extra',$2,$3,$4,$5,$6,$7,$8,FALSE,$9)`,
      [
        leadId,
        cleanText(body.group_name, 80) || 'Bổ sung',
        name,
        cleanText(body.unit, 40),
        target,
        parseLooseNumber(target),
        cleanText(body.period, 60),
        cleanText(body.note, 2000),
        actor.email,
      ],
    );
    return this.bundle(leadId, actor);
  }

  async patchKpi(id: number, body: Record<string, unknown>, actor: MxActor) {
    this.assertEdit(actor);
    const row = await this.pg.one(`SELECT * FROM crm_mx_kpis WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy KPI' });
    const sets: string[] = [];
    const params: unknown[] = [id];
    const push = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if ('actual_num' in body) {
      const sources = await this.loadActualSources(Number(row.lead_id), []);
      const actual = overlayKpi({
        name: str(row.name),
        unit: str(row.unit),
        stored: row.actual_num != null ? Number(row.actual_num) : null,
        hasPerformance: sources.campaigns.length > 0,
        totals: performanceTotals(sources.campaigns),
      });
      const err = kpiPatchError(!actual.fallback);
      if (err) throw new BadRequestException({ error: err });
      push('actual_num', parseLooseNumber(body.actual_num));
    }
    if ('period' in body && !(row.locked && str(row.period).trim())) push('period', cleanText(body.period, 60));
    if ('note' in body) push('note', cleanText(body.note, 2000));
    if (!row.locked) {
      if ('name' in body) push('name', cleanText(body.name, 200));
      if ('unit' in body) push('unit', cleanText(body.unit, 40));
      if ('target' in body) {
        push('target', cleanText(body.target, 120));
        push('target_num', parseLooseNumber(body.target));
      }
    }
    push('updated_by', actor.email);
    await this.pg.q(`UPDATE crm_mx_kpis SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
    return this.bundle(Number(row.lead_id), actor);
  }

  async deleteKpi(id: number, actor: MxActor) {
    this.assertEdit(actor);
    const row = await this.pg.one(`SELECT lead_id, locked FROM crm_mx_kpis WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy KPI' });
    if (row.locked) throw new BadRequestException({ error: 'KPI cam kết từ Marketing Plan đã khóa.' });
    await this.pg.q(`DELETE FROM crm_mx_kpis WHERE id = $1`, [id]);
    return this.bundle(Number(row.lead_id), actor);
  }

  /* 12 Report */
  private report(
    tasks: MxTask[],
    items: Array<MxItem & { review_status: string | null }>,
    budget: MxBudget,
    kpis: MxKpi[],
    submissions: MxSubmission[],
  ) {
    const done = tasks.filter((t) => t.status === 'HOAN_THANH').length;
    const content = items.filter((i) => i.kind === 'content');
    const media = items.filter((i) => i.kind === 'media');
    const crm = items.filter((i) => i.kind === 'crm');
    const okContent = content.filter((i) => i.review_status === 'approved' || i.status === 'published').length;
    const okMedia = media.filter((i) => i.review_status === 'approved' || i.status === 'published').length;
    const leadRows = crm.filter((i) => str(i.data.funnel_key) === 'valid_leads' || /lead/i.test(i.title));
    const leadTarget = leadRows.reduce((s, i) => s + (parseLooseNumber(i.data.target) ?? 0), 0);
    const leadActual = leadRows.reduce((s, i) => {
      const over = i.actuals?.actual;
      if (over && !over.fallback && typeof over.value === 'number') return s + over.value;
      return s + (parseLooseNumber(i.data.qualified) ?? parseLooseNumber(i.data.actual) ?? 0);
    }, 0);
    const measured = kpis.filter((k) => k.achieved_pct != null);
    const kpiOk = measured.filter((k) => (k.achieved_pct ?? 0) >= 100).length;
    const approved = submissions.filter((s) => s.status === 'approved').length;
    const pending = submissions.filter((s) => s.status === 'pending').length;
    const st = (n: number, d: number) => (d <= 0 ? 'Chưa có dữ liệu' : n >= d ? 'Đạt' : 'Đang triển khai');
    return {
      rows: [
        { key: 'tasks', label: 'Đầu việc hoàn thành', plan: tasks.length, actual: done, unit: 'việc', source: 'Quản lý công việc', status: st(done, tasks.length), pct: pct(done, tasks.length) },
        { key: 'content', label: 'Nội dung đã duyệt', plan: content.length, actual: okContent, unit: 'bài', source: 'Sản xuất nội dung · Phê duyệt', status: st(okContent, content.length), pct: pct(okContent, content.length) },
        ...(media.length
          ? [{ key: 'media', label: 'Video / Media đã duyệt', plan: media.length, actual: okMedia, unit: 'sản phẩm', source: 'Sản xuất Media · Phê duyệt', status: st(okMedia, media.length), pct: pct(okMedia, media.length) }]
          : []),
        { key: 'leads', label: 'Lead hợp lệ', plan: leadTarget, actual: leadActual, unit: 'lead', source: 'CRM & Chuyển đổi', status: st(leadActual, leadTarget), pct: pct(leadActual, leadTarget) },
        {
          key: 'budget',
          label: 'Ngân sách thực chi',
          plan: budget.total_planned_vnd,
          actual: budget.total_spent_vnd,
          unit: 'đ',
          source: budget.ads_actual && !budget.ads_actual.fallback ? budget.ads_actual.source_label : 'Theo dõi ngân sách',
          status: budget.total_planned_vnd ? `Đã dùng ${budget.burn_pct ?? 0}%` : 'Chưa có dữ liệu',
          pct: budget.burn_pct,
        },
        { key: 'kpi', label: 'KPI đạt mục tiêu', plan: measured.length, actual: kpiOk, unit: 'KPI', source: 'Theo dõi KPI', status: st(kpiOk, measured.length), pct: pct(kpiOk, measured.length) },
        {
          key: 'approvals',
          label: 'Bản nộp đã duyệt',
          plan: submissions.length,
          actual: approved,
          unit: 'bản',
          source: 'Trung tâm phê duyệt',
          status: pending ? `${pending} chờ duyệt` : st(approved, submissions.length),
          pct: pct(approved, submissions.length),
        },
      ],
      generated_at: new Date().toISOString(),
    };
  }

  async reportCsv(leadId: number, actor: MxActor): Promise<{ filename: string; csv: string }> {
    const b = await this.bundle(leadId, actor);
    const esc = (v: unknown) => {
      const s = v == null ? '' : String(v);
      return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines: string[] = [];
    lines.push(['Báo cáo Triển khai', b.lead.name, b.contract?.code ?? '', b.plan?.version_label ?? ''].map(esc).join(','));
    lines.push('');
    lines.push(['Hạng mục', 'Kế hoạch', 'Kết quả', 'Đơn vị', 'Nguồn', 'Trạng thái', '%'].map(esc).join(','));
    for (const r of b.report.rows) lines.push([r.label, r.plan, r.actual, r.unit, r.source, r.status, r.pct ?? ''].map(esc).join(','));
    lines.push('');
    lines.push(['Task ID', 'Nhóm', 'Công việc', 'Nhân sự', 'Deadline', 'Trạng thái', 'SLA'].map(esc).join(','));
    for (const t of b.tasks) lines.push([t.code, t.group_code, t.title, t.assignee_name, t.deadline ?? '', t.status_label, t.sla_label].map(esc).join(','));
    lines.push('');
    lines.push(['KPI', 'Mục tiêu', 'Thực tế', '% đạt', 'Nguồn'].map(esc).join(','));
    for (const k of b.kpis) {
      lines.push([k.name, k.target, k.actual_num ?? '', k.achieved_pct ?? '', k.source === 'mp' ? 'Marketing Plan 09' : 'Bổ sung'].map(esc).join(','));
    }
    return { filename: `bao-cao-trien-khai-lead-${leadId}.csv`, csv: '\ufeff' + lines.join('\r\n') };
  }

  /* Activation: Marketing Leader bấm "Triển Khai" */
  async activate(leadId: number, actor: MxActor) {
    const ctx = await this.loadContext(leadId);
    if (ctx.ws) {
      return { already: true, execution_href: `/crm/leads/${leadId}/execution`, summary: await this.summary(leadId, actor) };
    }
    if (!ctx.plan) throw new BadRequestException({ error: 'Lead chưa có Marketing Plan chính thức.' });
    if (ctx.workflow !== 'approved') throw new BadRequestException({ error: 'Marketing Plan chưa được CEO duyệt.' });
    if (!this.viewer(actor, ctx.project).can_activate) {
      throw new ForbiddenException({ error: 'Chỉ Marketing Leader được bấm Triển Khai.' });
    }
    const planId = Number(ctx.plan.id);
    const sections = parseSectionsJson(ctx.plan.mp_sections_json);
    const contract = this.contractMeta(ctx);

    // 1) Ensure the impl project exists (fixes the old `no_project` seed failure).
    const projectRow = await this.pg.one(
      `INSERT INTO crm_impl_projects (lead_id, contract_id, status, marketing_leader_id, project_code, assigned_at, accepted_at, created_at, updated_at)
       VALUES ($1, $2, 'DA_NHAN_LEADER', $3, $4, NOW(), NOW(), NOW(), NOW())
       ON CONFLICT (lead_id) DO UPDATE
         SET contract_id = COALESCE(crm_impl_projects.contract_id, EXCLUDED.contract_id),
             marketing_leader_id = COALESCE(crm_impl_projects.marketing_leader_id, EXCLUDED.marketing_leader_id),
             project_code = COALESCE(crm_impl_projects.project_code, EXCLUDED.project_code),
             updated_at = NOW()
       RETURNING id`,
      [leadId, contract?.id ?? null, actor.staffId, `PTT-L${leadId}`],
    );
    const projectId = Number(projectRow?.id);

    // 2) Real tasks from section 07 — single approval gate, idempotent MP|planId|uid.
    const staff = await this.mp.listActiveStaff();
    const workItems = normalizeWorkPlanItems(sections.work_plan?.content?.items, staff);
    const seed = workItems.length
      ? await this.mp.seedImplTasksFromWorkPlan({ planId, leadId, items: workItems, actor: actor.email })
      : { created: 0, skipped: 0, missing_assignee: 0, reason: 'no_items', task_ids: [] as number[], source_keys: [] as string[] };

    // 3) Workspace record + inherited operational rows (one time only).
    const today = ymd(new Date());
    const extras = await this.seedExtras(leadId, sections);
    const inserted = await this.pg.tx(async (client) => {
      const ins = await client.query(
        `INSERT INTO crm_mx_workspaces (lead_id, plan_id, project_id, mp_version, activated_by, activated_by_staff_id, cycle_start, cycle_end, snapshot_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9::jsonb)
         ON CONFLICT (lead_id) DO NOTHING
         RETURNING id`,
        [
          leadId,
          planId,
          projectId,
          Number(ctx.plan!.mp_version ?? 0),
          actor.email,
          actor.staffId,
          contract?.starts_on ?? today,
          contract?.ends_on ?? null,
          JSON.stringify({
            mp_version: Number(ctx.plan!.mp_version ?? 0),
            approved_at: iso(ctx.plan!.mp_approved_at),
            approved_by: str(ctx.plan!.mp_approved_by),
            sections,
            contract,
            seed,
          }),
        ],
      );
      if (!ins.rowCount) return false;
      await client.query(
        `UPDATE crm_impl_projects
            SET status = 'DANG_TRIEN_KHAI',
                tasks_activated_at = COALESCE(tasks_activated_at, NOW()),
                accepted_at = COALESCE(accepted_at, NOW()),
                updated_at = NOW()
          WHERE id = $1`,
        [projectId],
      );
      await client.query(
        `UPDATE crm_lead_presales
            SET implementation_handoff_status = 'claimed',
                implementation_owner_staff_id = COALESCE(implementation_owner_staff_id, $2),
                implementation_claimed_at = COALESCE(implementation_claimed_at, NOW()),
                updated_at = NOW()
          WHERE lead_id = $1 AND implementation_handoff_status = 'pending'`,
        [leadId, actor.staffId],
      );
      await this.seedInherited(client, leadId, sections, actor.email, extras);
      return true;
    });

    if (inserted && seed.created > 0) {
      const ids = workItems
        .filter((i) => i.assignee_staff_id && seed.source_keys.includes(`MP|${planId}|${i.uid}`))
        .map((i) => i.assignee_staff_id as number);
      await this.mp.notifyStaffIds(ids, {
        kind: 'impl_task_assigned',
        title: 'Có việc triển khai mới',
        body: `${this.leadMeta(ctx).name} — Marketing Leader đã bấm Triển Khai. Mở Không gian Triển khai để nhận việc.`,
        link_href: `/crm/leads/${leadId}/execution?tab=work`,
        meta: { lead_id: leadId, plan_id: planId },
      });
    }
    return {
      already: !inserted,
      execution_href: `/crm/leads/${leadId}/execution`,
      seed,
      summary: await this.summary(leadId, actor),
    };
  }

  private async seedExtras(leadId: number, sections: MpSectionsMap) {
    return {
      campaignKpis: await this.campaignKpiRows(leadId, sections),
      services: await this.quoteServiceHints(leadId),
    };
  }

  private async seedInherited(
    client: import('pg').PoolClient,
    leadId: number,
    sections: MpSectionsMap,
    actor: string,
    extras: { campaignKpis: Array<{ name: string; target: string; unit: string }>; services: ServiceHint[] },
  ) {
    const itemRows = await client.query(
      `SELECT kind, code, channel, title, data_json FROM crm_mx_items WHERE lead_id = $1`,
      [leadId],
    );
    const kpiRows = await client.query(`SELECT source, name, mp_index FROM crm_mx_kpis WHERE lead_id = $1`, [leadId]);
    const diff = diffInheritedSeed({
      sections,
      existingItems: itemRows.rows.map((r) => ({
        kind: str(r.kind),
        code: str(r.code),
        channel: str(r.channel),
        title: str(r.title),
        data: asRecord(r.data_json),
      })),
      existingKpis: kpiRows.rows.map((r) => ({ source: str(r.source), name: str(r.name) })),
      campaignKpis: extras.campaignKpis,
      services: extras.services,
    });
    const codes = itemRows.rows.map((r) => str(r.code));
    let order = itemRows.rows.length;
    for (const item of diff.items) {
      const code = nextItemCode(item.kind, codes);
      codes.push(code);
      order += 1;
      await client.query(
        `INSERT INTO crm_mx_items (lead_id, kind, code, title, group_code, channel, format, status, data_json, sort_order, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'planned',$8::jsonb,$9,$10)
         ON CONFLICT (lead_id, code) DO NOTHING`,
        [
          leadId,
          item.kind,
          code,
          item.title.slice(0, 300),
          item.group_code,
          item.channel,
          item.format,
          JSON.stringify(item.data),
          order,
          actor,
        ],
      );
    }
    let mpIndex = kpiRows.rows.reduce((max, r) => Math.max(max, Number(r.mp_index) || 0), 0);
    for (const kpi of diff.kpis) {
      mpIndex += 1;
      await client.query(
        `INSERT INTO crm_mx_kpis (lead_id, source, mp_index, group_name, name, unit, target, target_num, period, locked, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10)
         ON CONFLICT DO NOTHING`,
        [
          leadId,
          kpi.source,
          kpi.source === 'mp' ? mpIndex : null,
          kpi.group_name,
          kpi.name,
          kpi.unit,
          kpi.target,
          kpi.target_num,
          kpi.period,
          actor,
        ],
      );
    }
  }

  /** Insert MP 07 tasks that are not already keyed by MP|planId|uid. No-op when every uid exists. */
  async syncFromPlan(leadId: number, actor: MxActor) {
    const ctx = await this.loadContext(leadId);
    const viewer = this.viewer(actor, ctx.project);
    if (!viewer.can_review) {
      throw new ForbiddenException({ error: 'Chỉ Marketing Leader hoặc Super-Admin mới được đồng bộ từ Plan.' });
    }
    if (!ctx.ws || !ctx.plan || !ctx.sections) {
      throw new BadRequestException({ error: 'Không gian Triển khai chưa kích hoạt hoặc chưa có Marketing Plan.' });
    }
    const planId = Number(ctx.plan.id);
    const projectId = this.projectIdOf(ctx);
    if (!projectId) {
      throw new BadRequestException({ error: 'Chưa có dự án Triển khai để đồng bộ.' });
    }
    const raw = asRows(ctx.sections.work_plan?.content?.items);
    const staff = await this.mp.listActiveStaff();
    const normalized = normalizeWorkPlanItems(raw, staff);
    const planKeys = new Set(normalized.map((item) => workPlanTaskSourceKey(planId, item.uid)));
    const existing = await this.pg.q<{ id: number; title: string; status: string; source_key: string }>(
      `SELECT id, title, status, source_key FROM crm_impl_tasks WHERE project_id = $1 AND source_key LIKE $2`,
      [projectId, `MP|${planId}|%`],
    );
    const have = new Set(existing.map((r) => str(r.source_key)));
    const missing = normalized.filter((item) => !have.has(workPlanTaskSourceKey(planId, item.uid)));
    let addedCount = 0;
    if (missing.length) {
      const seeded = await this.mp.seedImplTasksFromWorkPlan({ planId, leadId, items: missing, actor: actor.email });
      addedCount = Number((seeded as { created?: number })?.created ?? missing.length);
    }
    const removedFromPlan = existing
      .filter((r) => str(r.status).toUpperCase() !== 'HUY' && !planKeys.has(str(r.source_key)))
      .map((r) => ({ task_id: Number(r.id), title: str(r.title), status: str(r.status) }));
    const bundle = await this.bundle(leadId, actor);
    return {
      added_count: addedCount,
      removed_from_plan: removedFromPlan,
      bundle,
    };
  }

  private async seedMissingTasks(leadId: number, planId: number, sections: MpSectionsMap, actor: string) {
    if (!(planId > 0)) return;
    const ws = await this.pg.one(`SELECT plan_id, snapshot_json FROM crm_mx_workspaces WHERE lead_id = $1`, [leadId]);
    const snapPlan = Number(asRecord(ws?.snapshot_json).plan_id);
    const frozen = Number(ws?.plan_id) || (Number.isFinite(snapPlan) && snapPlan > 0 ? snapPlan : 0);
    if (!shouldSeedMissingTasks(frozen, planId)) return;
    const raw = asRows(sections.work_plan?.content?.items);
    if (!raw.length) return;
    const project = await this.pg.one(`SELECT id FROM crm_impl_projects WHERE lead_id = $1`, [leadId]);
    if (!project) return;
    const projectId = Number(project.id);
    const existing = await this.pg.q<{ source_key: string }>(
      `SELECT source_key FROM crm_impl_tasks WHERE project_id = $1 AND source_key LIKE $2`,
      [projectId, `MP|${planId}|%`],
    );
    const have = new Set(existing.map((r) => str(r.source_key)));
    const pending = raw.filter((it) => workPlanSeedIsPending(planId, { uid: it.uid || it.id }, have));
    if (!pending.length) return;
    const staff = await this.mp.listActiveStaff();
    const missing = normalizeWorkPlanItems(pending, staff).filter((item) => !have.has(workPlanTaskSourceKey(planId, item.uid)));
    if (!missing.length) return;
    await this.mp.seedImplTasksFromWorkPlan({ planId, leadId, items: missing, actor });
  }

  private async campaignKpiRows(leadId: number, sections: MpSectionsMap) {
    const kpi = asRecord(sections.kpi?.content);
    const hasMp = [...asRows(kpi.kpis), ...asRows(kpi.kpis_extra)].some((k) => str(k.name).trim());
    if (hasMp) return [];
    try {
      const row = await this.pg.one<{ campaign_kpi_json?: unknown }>(
        `SELECT campaign_kpi_json FROM crm_service_lifecycle WHERE lead_id = $1 ORDER BY id DESC LIMIT 1`,
        [leadId],
      );
      const raw = row?.campaign_kpi_json;
      if (!raw) return [];
      const targets = parseCampaignKpi(raw).targets;
      const rows: Array<{ name: string; target: string; unit: string }> = [];
      if (targets.goal.trim()) rows.push({ name: 'Mục tiêu truyền thông', target: targets.goal, unit: '' });
      for (const key of CAMPAIGN_KPI_METRIC_KEYS) {
        const val = targets[key];
        if (val == null) continue;
        rows.push({ name: CAMPAIGN_KPI_METRIC_LABELS[key], target: String(val), unit: key === 'ctr' ? '%' : '' });
      }
      return rows;
    } catch {
      return [];
    }
  }

  private async quoteServiceHints(leadId: number): Promise<ServiceHint[]> {
    try {
      const row = await this.pg.one<{ quote_sheet?: unknown }>(
        `SELECT quote_sheet FROM crm_lead_presales WHERE lead_id = $1 ORDER BY id DESC LIMIT 1`,
        [leadId],
      );
      const stored = readStoredQuoteSheet(row?.quote_sheet);
      return stored.lines
        .filter((line) => line.included && line.item_code)
        .map((line) => ({
          item_code: line.item_code,
          group_code: line.item_code.split('-')[0] || '',
          title: '',
          included: true,
        }));
    } catch {
      return [];
    }
  }

  private async notifyLeader(leadId: number, input: { kind: string; title: string; body: string }) {
    const project = await this.pg.one(`SELECT marketing_leader_id FROM crm_impl_projects WHERE lead_id = $1`, [leadId]);
    if (!project?.marketing_leader_id) return;
    await this.mp.notifyStaffIds([Number(project.marketing_leader_id)], {
      ...input,
      link_href: `/crm/leads/${leadId}/execution?tab=approvals`,
      meta: { lead_id: leadId },
    });
  }

  private async quiet<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  }

  private async loadPerfCampaigns(clientId: string): Promise<PerfCampaign[]> {
    const rows = await this.pg.q(
      `SELECT dp.channel,
              dp.external_campaign_id,
              MAX(dp.external_campaign_name) AS external_campaign_name,
              MAX(hc.name) AS hub_name,
              MAX(hc.utm_campaign) AS utm_campaign,
              MAX(hcm.external_campaign_name) AS map_name,
              SUM(dp.spend) AS spend,
              SUM(dp.leads_crm) AS leads_crm,
              SUM(dp.leads_platform) AS leads_platform,
              SUM(dp.conversions) AS conversions,
              MAX(dp.synced_at) AS synced_at
         FROM daily_performance dp
         LEFT JOIN hub_campaign_map hcm ON hcm.id = dp.hub_campaign_map_id
         LEFT JOIN hub_campaigns hc ON hc.id = hcm.hub_campaign_id
        WHERE dp.client_id = $1::uuid
          AND (dp.insight_level = 'campaign' OR dp.insight_level IS NULL)
          AND COALESCE(dp.external_campaign_id, '') <> ''
        GROUP BY dp.channel, dp.external_campaign_id`,
      [clientId],
    );
    return rows.map((r) => ({
      channel: str(r.channel),
      external_campaign_id: str(r.external_campaign_id),
      external_campaign_name: str(r.external_campaign_name),
      hub_name: str(r.hub_name),
      map_name: str(r.map_name),
      utm_campaign: str(r.utm_campaign),
      spend: Number(r.spend) || 0,
      leads_crm: Number(r.leads_crm) || 0,
      leads_platform: Number(r.leads_platform) || 0,
      conversions: Number(r.conversions) || 0,
      synced_at: iso(r.synced_at),
    }));
  }

  private async loadActualSources(leadId: number, taskIds: number[]) {
    const clientId = await this.quiet(async () => {
      const row = await this.pg.one<{ client_id: string | null }>(
        `SELECT COALESCE(
           (SELECT c.id::text FROM crm_leads l JOIN clients c ON c.id = l.agency_client_id WHERE l.sqlite_lead_id = $1 LIMIT 1),
           (SELECT c.id::text FROM clients c WHERE c.code = 'L' || $1::text LIMIT 1)
         ) AS client_id`,
        [leadId],
      );
      return row?.client_id ?? null;
    }, null);
    const campaigns = clientId ? await this.quiet(() => this.loadPerfCampaigns(clientId), []) : [];
    const childLeads = clientId
      ? await this.quiet(async () => {
          const rows = await this.pg.q<{ channel: string; source: string; campaign_id: string }>(
            `SELECT COALESCE(channel, '') AS channel,
                    COALESCE(source, '') AS source,
                    COALESCE(campaign_id, '') AS campaign_id
               FROM crm_leads
              WHERE agency_client_id = $1::uuid
                AND sqlite_lead_id IS DISTINCT FROM $2
                AND COALESCE(campaign_id, '') !~* '^seed-camp-'`,
            [clientId, leadId],
          );
          return rows.map((r) => ({ channel: str(r.channel), source: str(r.source), campaign_id: str(r.campaign_id) }));
        }, [])
      : [];
    const calendar = await this.quiet(async () => {
      const rows = await this.pg.q<{ title: string; channel: string; published_at: unknown; scheduled_at: unknown }>(
        `SELECT ci.title, ci.channel, ci.published_at, cs.scheduled_at
           FROM crm_service_lifecycle life
           JOIN cmkt_content_items ci ON ci.lifecycle_id = life.id
           LEFT JOIN cmkt_calendar_slots cs ON cs.item_id = ci.id
          WHERE life.lead_id = $1
            AND (ci.published_at IS NOT NULL OR cs.scheduled_at IS NOT NULL)`,
        [leadId],
      );
      return rows.map((r) => ({
        title: str(r.title),
        channel: str(r.channel),
        published_at: iso(r.published_at),
        scheduled_at: iso(r.scheduled_at),
      }));
    }, []);
    const hours = new Map<number, { hours: number; count: number; synced_at: string | null }>();
    const taskFiles = new Map<number, MxSourcedFile[]>();
    if (taskIds.length) {
      await this.quiet(async () => {
        const rows = await this.pg.q<{ task_id: string; hours: string; n: string; synced_at: unknown }>(
          `SELECT task_id, COALESCE(SUM(hours), 0) AS hours, COUNT(*)::int AS n, MAX(created_at) AS synced_at
             FROM crm_impl_task_logs
            WHERE log_type = 'hours' AND task_id = ANY($1::bigint[])
            GROUP BY task_id`,
          [taskIds],
        );
        for (const r of rows) {
          hours.set(Number(r.task_id), { hours: Number(r.hours) || 0, count: Number(r.n) || 0, synced_at: iso(r.synced_at) });
        }
        return true;
      }, false);
      await this.quiet(async () => {
        const rows = await this.pg.q<{ task_id: string; review_status: string; submitted_at: unknown; attachments: unknown }>(
          `SELECT task_id, review_status, submitted_at, attachments
             FROM crm_impl_task_submissions
            WHERE task_id = ANY($1::bigint[])
            ORDER BY submitted_at DESC`,
          [taskIds],
        );
        for (const r of rows) {
          const id = Number(r.task_id);
          const names = attachmentNames(r.attachments);
          const list = taskFiles.get(id) ?? [];
          const submitted = iso(r.submitted_at);
          if (!names.length) list.push(sourcedFile({ fileName: 'Bản nộp', status: str(r.review_status), submittedAt: submitted }));
          else for (const name of names) list.push(sourcedFile({ fileName: name, status: str(r.review_status), submittedAt: submitted }));
          taskFiles.set(id, list);
        }
        return true;
      }, false);
    }
    return { campaigns, childLeads, calendar, hours, taskFiles };
  }

  private applyItemActuals(
    item: MxItem,
    sources: Awaited<ReturnType<MarketingExecutionService['loadActualSources']>>,
    files: MxSourcedFile[],
  ): MxItem {
    const ads = item.kind === 'ads' ? overlayAdsRows([this.adsRef(item)], sources.campaigns).get(String(item.id)) : null;
    const publish =
      item.kind === 'content' || item.kind === 'media'
        ? overlayPublish({ title: item.title, channel: item.channel, publishAt: item.publish_at }, sources.calendar)
        : null;
    const funnel =
      item.kind === 'crm'
        ? overlayFunnelRow({
            title: item.title,
            funnelKey: str(item.data.funnel_key),
            channel: item.channel || str(item.data.source_channel),
            storedActual: parseLooseNumber(item.data.actual),
            storedConverted: parseLooseNumber(item.data.converted),
            campaigns: sources.campaigns,
            childLeads: sources.childLeads,
          })
        : null;
    return {
      ...item,
      files,
      actuals: {
        ...(ads ? { spend: ads.spend, leads: ads.leads, conversions: ads.conversions } : {}),
        ...(publish ? { publish_at: publish } : {}),
        ...(funnel ? { actual: funnel.actual, converted: funnel.converted } : {}),
      },
    };
  }

  private adsRef(item: MxItem) {
    return {
      id: item.id,
      title: item.title,
      channel: item.channel,
      externalId: str(item.data.external_campaign_id),
      typedSpend: parseLooseNumber(item.data.spend_vnd),
      typedLeads: parseLooseNumber(item.data.leads),
    };
  }

  private filesForItem(item: MxItem, submissions: MxSubmission[], taskFiles: Map<number, MxSourcedFile[]>): MxSourcedFile[] {
    const fromMx = submissions
      .filter((s) => s.item_id === item.id)
      .map((s) => sourcedFile({ fileName: s.file_name || s.file_url, status: s.status, submittedAt: s.submitted_at }));
    const fromTask = item.task_id != null ? taskFiles.get(item.task_id) ?? [] : [];
    return [...fromMx, ...fromTask];
  }

  private applyTaskActuals(
    task: MxTask,
    sources: Awaited<ReturnType<MarketingExecutionService['loadActualSources']>>,
    submissions: MxSubmission[],
  ): MxTask {
    const log = sources.hours.get(task.id);
    const hours = resolveTaskHours({
      actualHours: task.actual_hours,
      logHours: log?.hours ?? null,
      logCount: log?.count ?? 0,
      latestLogAt: log?.synced_at ?? null,
    });
    const mxFiles = submissions
      .filter((s) => s.task_id === task.id)
      .map((s) => sourcedFile({ fileName: s.file_name || s.file_url, status: s.status, submittedAt: s.submitted_at }));
    return {
      ...task,
      actual_hours: !hours.fallback && typeof hours.value === 'number' ? hours.value : task.actual_hours,
      hours,
      files: [...(sources.taskFiles.get(task.id) ?? []), ...mxFiles],
    };
  }

  private overlayKpiRows<T extends { name: string; unit: string; actual_num: number | null; target_num: number | null; achieved_pct: number | null }>(
    rows: T[],
    campaigns: PerfCampaign[],
  ): Array<T & { actual: MxActual; achieved_pct: number | null }> {
    const totals = performanceTotals(campaigns);
    const has = campaigns.length > 0;
    return rows.map((k) => {
      const actual = overlayKpi({ name: k.name, unit: k.unit, stored: k.actual_num, hasPerformance: has, totals });
      const shown = !actual.fallback && typeof actual.value === 'number' ? actual.value : k.actual_num;
      return { ...k, actual, achieved_pct: shown != null && k.target_num ? pct(shown, k.target_num) : null };
    });
  }

  async staffWorkload(excludePlanId?: number | null) {
    return { staff: await loadStaffWorkload(this.pg.db, { excludePlanId: excludePlanId ?? null }) };
  }

  async staffIdByEmail(email: string): Promise<number | null> {
    if (!email) return null;
    const row = await this.pg.one<{ id: string }>(
      `SELECT id FROM crm_staff WHERE lower(trim(email)) = lower(trim($1)) ORDER BY active DESC, id LIMIT 1`,
      [email],
    );
    return row ? Number(row.id) : null;
  }
}
