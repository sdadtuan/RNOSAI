import { BadRequestException, ForbiddenException, Injectable, NotFoundException, forwardRef, Inject } from '@nestjs/common';
import { loadOfficialMarketingPlanGate } from '../marketing-plans/marketing-plan-impl-gate.pg.util';
import { projectLedByActiveAiStaff } from './impl-ai-leader.pg.util';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Response } from 'express';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { LeadsFunnelPgRepository } from '../leads-funnel/leads-funnel-pg.repository';
import { staffMayViewMonthlySalary } from '../crm-staff/staff-ceo-salary.util';
import { StaffWorkloadService } from '../crm-staff/staff-workload.service';
import { readImplConfig } from '../crm-staff/crm-impl-config.pg.util';
import { LeadsContractPgRepository } from './leads-contract-pg.repository';
import { prefillRowsFromQuoteSheet, quoteSellTotalFromSheet } from './impl-plan-prefill.util';
import { calcImplPlanCostSummary, stripCostFromPlanPayload } from './impl-plan-cost.util';
import {
  IMPL_PROJECT_PLAN_MIN_STATUS,
  canReviseAfterReturn,
  newestPlanVersionById,
  validatePlanSubmitRows,
  type ImplPlanRowInput,
} from './impl-plan-version.util';
import { buildImplPlanMarketingXlsx } from './impl-plan-xlsx';
import { ImplPlanPgRepository } from './impl-plan-pg.repository';
import { ImplTaskService } from './impl-task.service';
import {
  buildPlanProposal,
  planHasUnassigned,
  type PlanProposalRowSource,
  type PlanProposalStaff,
} from './impl-plan-proposal.util';
import { loadOpenBookedByStaff } from './impl-task-schedule.pg.util';
import { saigonYmd } from './impl-task-schedule.util';
import {
  assembleScheduleExportBundle,
  scheduleFileVersionToken,
  type ScheduleExportRowMeta,
} from './impl-plan-schedule-export.util';
import { renderImplPlanScheduleXlsx } from './impl-plan-schedule-xlsx';

@Injectable()
export class ImplPlanService {
  constructor(
    private readonly planPg: ImplPlanPgRepository,
    private readonly contractPg: LeadsContractPgRepository,
    private readonly funnelPg: LeadsFunnelPgRepository,
    private readonly staffAuth: StaffAuthService,
    private readonly notifications: StaffNotificationsRepository,
    @Inject(forwardRef(() => ImplTaskService))
    private readonly implTasks: ImplTaskService,
    private readonly staffWorkload: StaffWorkloadService,
  ) {}

  private async actorStaffId(staffUser?: StaffJwtPayload): Promise<number | null> {
    if (!staffUser) return null;
    return this.staffAuth.resolveCrmStaffUserId(staffUser);
  }

  private async isCeoOrSuperAdmin(staffUser: StaffJwtPayload | undefined, viaInternal: boolean): Promise<boolean> {
    if (viaInternal) return true;
    if (!staffUser) return false;
    if (await this.staffAuth.isSuperAdminUser(staffUser)) return true;
    const me = await this.staffAuth.me(staffUser);
    const position = String(me.position_code ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '');
    return position === 'ceo';
  }

  private async mayEditPlan(
    project: { marketing_leader_id: number | null; status: string },
    staffId: number | null,
    viaInternal: boolean,
    staffUser?: StaffJwtPayload,
  ): Promise<boolean> {
    if (viaInternal) return true;
    if (staffUser && (await this.staffAuth.isSuperAdminUser(staffUser))) return true;
    if (staffUser && (await this.isCeoOrSuperAdmin(staffUser, false))) return true;
    if (staffId != null && project.marketing_leader_id === staffId) return true;
    return false;
  }

  private dataRoot(): string {
    return join(__dirname, '..', '..', 'data', 'impl-plans');
  }

  private async enrichRowsWithNames(
    rows: import('./impl-plan-pg.repository').ImplPlanRowRow[],
  ): Promise<Array<Record<string, unknown>>> {
    return this.planPg.withClient(async (client) => {
      const ids = [...new Set(rows.map((r) => r.assignee_staff_id).filter((id): id is number => id != null))];
      const names = new Map<number, string>();
      if (ids.length) {
        const r = await client.query(`SELECT id, name FROM crm_staff WHERE id = ANY($1::bigint[])`, [ids]);
        for (const row of r.rows) names.set(Number(row.id), String(row.name ?? ''));
      }
      return rows.map((r) => ({
        ...r,
        assignee_name: r.assignee_staff_id != null ? names.get(r.assignee_staff_id) ?? '' : '',
      }));
    });
  }

  private async costBlock(
    rows: import('./impl-plan-pg.repository').ImplPlanRowRow[],
    quoteSell: number,
    viaInternal: boolean,
    staffUser?: StaffJwtPayload,
  ): Promise<Record<string, unknown> | null> {
    const may = await staffMayViewMonthlySalary(this.staffAuth, staffUser, viaInternal);
    if (!may) return null;
    return this.planPg.withClient(async (client) => {
      const cfg = await readImplConfig(client);
      const comp = await this.planPg.staffSalaryAndRole(client, rows);
      const roleHourly = await this.planPg.roleAppliedHourlyMap(
        client,
        rows.map((r) => r.role_id ?? '').filter(Boolean),
      );
      const inputs = rows.map((r) => {
        const c = r.assignee_staff_id != null ? comp.get(r.assignee_staff_id) : undefined;
        const roleRate = r.role_id ? roleHourly.get(r.role_id) ?? null : null;
        return {
          row_id: r.id,
          planned_hours: r.planned_hours,
          assignee_staff_id: r.assignee_staff_id,
          monthly_salary_vnd: c?.monthly_salary_vnd ?? null,
          role_applied_hourly: c?.role_applied_hourly ?? roleRate ?? null,
        };
      });
      return calcImplPlanCostSummary(inputs, quoteSell, cfg.standard_monthly_hours) as unknown as Record<string, unknown>;
    });
  }

  async getPlan(leadId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) return { project: null, plan: null };
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const canViewCost = await staffMayViewMonthlySalary(this.staffAuth, staffUser, viaInternal);
    const bundle = await this.planPg.withClient(async (client) => {
      const planId = await this.planPg.getPlanId(client, project.id);
      if (!planId) {
        return {
          plan_id: null as number | null,
          versions: [],
          editable: null,
          effective: null,
          returned: null,
          submitted: null,
          rows: [] as import('./impl-plan-pg.repository').ImplPlanRowRow[],
          effective_version_id: null as number | null,
        };
      }
      const plans = await client.query(`SELECT * FROM crm_impl_plans WHERE id = $1`, [planId]);
      const plan = plans.rows[0] as Record<string, unknown>;
      const effectiveId = plan.effective_version_id != null ? Number(plan.effective_version_id) : null;
      const versions = await this.planPg.listVersions(client, planId);
      const editable = await this.planPg.findEditableVersion(client, planId);
      const effective = await this.planPg.effectiveVersion(client, planId, effectiveId);
      const submitted = versions.find((v) => v.status === 'submitted') ?? null;
      const returned = versions.filter((v) => v.status === 'returned').sort((a, b) => b.id - a.id)[0] ?? null;
      const focus = editable ?? submitted ?? returned ?? effective;
      const rows = focus ? await this.planPg.loadRows(client, focus.id) : [];
      return {
        plan_id: planId,
        versions,
        editable,
        effective,
        submitted,
        returned,
        rows,
        effective_version_id: effectiveId,
      };
    });

    const quoteSheet = await this.funnelPg.getQuoteSheet(leadId, null, {
      asPrivileged: viaInternal || isCeo,
      canViewMoney: canViewCost,
    });
    const quoteSell = quoteSellTotalFromSheet(quoteSheet);
    const rowsOut = await this.enrichRowsWithNames(bundle.rows);
    const cost = bundle.rows.length ? await this.costBlock(bundle.rows, quoteSell, viaInternal, staffUser) : null;
    const mayLeaderEdit = await this.mayEditPlan(project, staffId, viaInternal, staffUser);
    const canEditRows = mayLeaderEdit && Boolean(bundle.editable);
    const canCreatePlan = mayLeaderEdit && !bundle.plan_id;
    const canRevise = canReviseAfterReturn(mayLeaderEdit, bundle.versions, bundle.editable);
    const submittedVersion = bundle.versions.find((v) => v.status === 'submitted');
    const canReview = isCeo && Boolean(submittedVersion);
    const hasApproved = Boolean(bundle.effective_version_id);
    const canRequestChange =
      mayLeaderEdit &&
      hasApproved &&
      project.status === 'DA_DUYET_KE_HOACH' &&
      !bundle.editable;

    const payload: Record<string, unknown> = {
      project,
      plan: bundle.plan_id
        ? {
            id: bundle.plan_id,
            effective_version_id: bundle.effective_version_id,
            versions: bundle.versions,
            current_version: newestPlanVersionById(bundle.versions),
            rows: rowsOut,
            quote_sell_total_vnd: quoteSell,
            cost_summary: cost,
          }
        : null,
      capabilities: {
        can_edit: canEditRows,
        can_create: canCreatePlan,
        can_revise: canRevise,
        can_submit: canEditRows,
        can_review: canReview,
        can_request_change: canRequestChange,
        can_view_cost: canViewCost,
      },
    };
    if (!canViewCost) return stripCostFromPlanPayload(payload);
    return payload;
  }


  /**
   * Official-MP gate, bypassed ONLY on AI-led Triển khai projects: the project's marketing_leader_id is an
   * active AI staff member. Human-led projects keep the normal CEO Marketing Plan approval gate.
   */
  private async assertMarketingPlanGate(leadId: number) {
    const gate = await this.planPg.withClient(async (client) => {
      if (await projectLedByActiveAiStaff(client, leadId)) return null;
      return loadOfficialMarketingPlanGate(client, leadId);
    });
    if (gate?.blocking) {
      throw new ForbiddenException({
        error: 'marketing_plan_gate',
        message: gate.message,
        plan_id: gate.plan_id,
      });
    }
  }

  async createDraft(leadId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    await this.assertMarketingPlanGate(leadId);
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    if (!IMPL_PROJECT_PLAN_MIN_STATUS.has(project.status)) {
      throw new ForbiddenException({ error: 'project_not_ready' });
    }
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const canViewCost = await staffMayViewMonthlySalary(this.staffAuth, staffUser, viaInternal);
    const sheet = await this.funnelPg.getQuoteSheet(leadId, null, { asPrivileged: true, canViewMoney: canViewCost });
    const out = await this.planPg.withClient(async (client) => {
      const lib = await this.planPg.libraryMetaMap(client);
      const prefill = prefillRowsFromQuoteSheet(sheet, lib);
      return this.planPg.insertPlanDraft(client, project.id, leadId, staffId, prefill);
    });
    const quoteSell = quoteSellTotalFromSheet(sheet);
    const rowsOut = await this.enrichRowsWithNames(out.rows);
    const cost = await this.costBlock(out.rows, quoteSell, viaInternal, staffUser);
    const payload = {
      plan_id: out.plan_id,
      version: out.version,
      rows: rowsOut,
      quote_sell_total_vnd: quoteSell,
      cost_summary: cost,
    };
    return canViewCost ? payload : stripCostFromPlanPayload(payload);
  }

  async updateRows(
    leadId: number,
    versionId: number,
    rows: ImplPlanRowInput[],
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const updated = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      const ver = await this.planPg.versionById(client, versionId);
      if (!ver) throw new NotFoundException({ error: 'version_not_found' });
      const assignees = rows.map((r) => Number(r.assignee_staff_id ?? 0)).filter((id) => id > 0);
      await this.planPg.validateActiveAssignees(client, assignees);
      const saved = await this.planPg.replaceRows(client, versionId, ver.status, rows);
      return saved;
    });
    const canViewCost = await staffMayViewMonthlySalary(this.staffAuth, staffUser, viaInternal);
    const sheet = await this.funnelPg.getQuoteSheet(leadId, null, { asPrivileged: true, canViewMoney: canViewCost });
    const quoteSell = quoteSellTotalFromSheet(sheet);
    const rowsOut = await this.enrichRowsWithNames(updated);
    const cost = await this.costBlock(updated, quoteSell, viaInternal, staffUser);
    const payload = { version_id: versionId, rows: rowsOut, cost_summary: cost };
    return canViewCost ? payload : stripCostFromPlanPayload(payload);
  }

  async libraryPicker() {
    return this.planPg.withClient((client) => this.planPg.libraryPicker(client));
  }

  async assignees(_leadId: number, roleId: string, versionId?: number) {
    // Status is current open tasks. This draft's hours are not tasks yet, so they do not change the badge.
    return this.staffWorkload.assigneeCandidates(roleId, versionId ?? null, new Map());
  }

  private proposalSourcesFromDb(rows: import('./impl-plan-pg.repository').ImplPlanRowRow[]): PlanProposalRowSource[] {
    const idToKey = new Map(rows.map((row) => [row.id, `id-${row.id}`]));
    return rows.map((row) => ({
      key: `id-${row.id}`,
      row_id: row.id,
      sort_order: row.sort_order,
      title: row.title,
      role_id: row.role_id,
      item_code: row.item_code,
      qty: row.qty,
      planned_hours: Number(row.planned_hours) || 0,
      assignee_staff_id: row.assignee_staff_id,
      due_locked: row.due_locked,
      deadline_at: row.deadline_at,
      predecessor_keys: row.predecessor_row_ids
        .map((id) => idToKey.get(id))
        .filter((key): key is string => Boolean(key)),
    }));
  }

  private proposalSourcesFromDraft(draft: ImplPlanRowInput[]): PlanProposalRowSource[] {
    return draft.map((row, index) => {
      const key = row.id != null ? `id-${row.id}` : `i-${index}`;
      const predecessor_keys = (row.predecessor_indexes ?? [])
        .filter((i) => i >= 0 && i < draft.length && i !== index)
        .map((i) => (draft[i].id != null ? `id-${draft[i].id}` : `i-${i}`));
      return {
        key,
        row_id: row.id ?? null,
        sort_order: row.sort_order ?? index,
        title: row.title,
        role_id: row.role_id ?? null,
        item_code: row.item_code ?? null,
        qty: Number(row.qty) > 0 ? Number(row.qty) : 1,
        planned_hours: Number(row.planned_hours) || 0,
        assignee_staff_id: row.assignee_staff_id ?? null,
        due_locked: Boolean(row.due_locked),
        deadline_at: row.deadline_at ?? null,
        predecessor_keys,
      };
    });
  }

  private async computeProposalBundle(sources: PlanProposalRowSource[]) {
    const roleIds = new Set<string>();
    return this.planPg.withClient(async (client) => {
      const [roleLabels, libraryStaffQtyByCode, lib] = await Promise.all([
        this.planPg.quoteRoleLabelMap(client),
        this.planPg.libraryDefaultQtyByCode(client),
        this.planPg.libraryMetaMap(client),
      ]);
      const libraryRoleByCode = new Map<string, string>();
      for (const [code, meta] of lib) {
        if (meta.quote_role_id) libraryRoleByCode.set(code, meta.quote_role_id);
      }
      for (const row of sources) {
        const role = row.role_id ?? (row.item_code ? libraryRoleByCode.get(row.item_code) : null);
        if (role) roleIds.add(role);
      }
      const candidatesByRole = new Map<string, PlanProposalStaff[]>();
      const baseRanhByStaff = new Map<number, Date>();
      for (const roleId of roleIds) {
        const raw = await this.staffWorkload.assigneeCandidates(roleId, null, new Map());
        const list: PlanProposalStaff[] = raw.map((c) => ({
          staff_id: c.staff_id,
          name: c.name,
          open_task_count: c.open_task_count,
          workload_status: c.workload_status,
          ranh_tu: c.ranh_tu,
        }));
        candidatesByRole.set(roleId, list);
        for (const c of list) {
          const at = new Date(c.ranh_tu);
          if (!Number.isNaN(at.getTime())) baseRanhByStaff.set(c.staff_id, at);
        }
      }
      const booked = await loadOpenBookedByStaff(client);
      return buildPlanProposal({
        rows: sources,
        candidatesByRole,
        baseRanhByStaff,
        existingByAssignee: booked,
        roleLabels,
        libraryStaffQtyByCode,
        libraryRoleByCode,
      });
    });
  }

  async getProposal(
    leadId: number,
    versionId: number,
    draftRows?: ImplPlanRowInput[],
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
      if (!isCeo) throw new ForbiddenException({ error: 'missing_cap' });
    }
    const sources = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      const dbRows = await this.planPg.loadRows(client, versionId);
      return draftRows?.length ? this.proposalSourcesFromDraft(draftRows) : this.proposalSourcesFromDb(dbRows);
    });
    const proposal = await this.computeProposalBundle(sources);
    return { version_id: versionId, ...proposal };
  }

  async applyProposal(leadId: number, versionId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const proposal = await this.getProposal(leadId, versionId, undefined, staffUser, viaInternal);
    const patches = proposal.rows
      .filter((row) => row.row_id != null && row.suggested_slots[0]?.staff_id)
      .map((row) => ({ row_id: row.row_id as number, assignee_staff_id: row.suggested_slots[0].staff_id }));
    const filled = await this.planPg.withClient((client) => this.planPg.fillEmptyAssignees(client, patches));
    const rows = await this.planPg.withClient((client) => this.planPg.loadRows(client, versionId));
    return { filled, rows: await this.enrichRowsWithNames(rows) };
  }

  async submit(leadId: number, versionId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    await this.assertMarketingPlanGate(leadId);
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const rows = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      return this.planPg.loadRows(client, versionId);
    });
    if (planHasUnassigned(rows)) {
      throw new BadRequestException('Còn dòng chưa phân công người thực hiện.');
    }
    const errors = validatePlanSubmitRows(rows);
    const roleErrors = await this.planPg.withClient((client) =>
      this.planPg.validateAssigneeRolesForSubmit(client, rows),
    );
    const allErrors = [...errors, ...roleErrors];
    if (allErrors.length) return { ok: false, errors: allErrors };
    const schedule = await this.getProposal(leadId, versionId, undefined, staffUser, viaInternal);
    const version = await this.planPg.withTransaction(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link) throw new NotFoundException({ error: 'version_not_found' });
      const rowByKey = new Map(schedule.rows.map((row) => [row.key, row]));
      const dbRows = await this.planPg.loadRows(client, versionId);
      const updates = dbRows
        .map((row) => {
          const slot = rowByKey.get(`id-${row.id}`);
          if (!slot?.scheduled_due_at || row.due_locked) return null;
          const due = new Date(slot.scheduled_due_at);
          if (Number.isNaN(due.getTime())) return null;
          return {
            row_id: row.id,
            deadline: saigonYmd(due),
            deadline_at: slot.scheduled_due_at,
          };
        })
        .filter((item): item is { row_id: number; deadline: string; deadline_at: string } => item != null);
      if (updates.length) await this.planPg.applyRowScheduleFromProposal(client, updates);
      await this.planPg.persistVersionProjectWindow(
        client,
        versionId,
        schedule.summary.planned_start_at,
        schedule.summary.planned_end_at,
      );
      return this.planPg.submitVersion(client, versionId, staffId, link.project_id);
    });
    const ceoIds = await this.contractPg.ceoAuthUserIds();
    await this.notifyUsers(ceoIds, 'Kế hoạch MKT chờ CEO duyệt', `Lead #${leadId} — Leader đã trình kế hoạch.`, leadId);
    return { ok: true, version };
  }

  /**
   * AI fast path: on a project led by an active AI staff member, validate the AI-prepared draft plan with the same
   * checks as submit, then make it the effective version WITHOUT submitting to or being approved by the CEO.
   * The version stays 'draft' (no reviewed_by). Refuses when the project leader is not AI.
   */
  async markAiPreparedDraftReady(
    leadId: number,
    versionId: number,
    staffUser?: StaffJwtPayload,
  ): Promise<{ ok: boolean; errors?: string[] }> {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const aiLed = await this.planPg.withClient((client) => projectLedByActiveAiStaff(client, leadId));
    if (!aiLed) throw new ForbiddenException({ error: 'not_ai_led', message: 'Chỉ áp dụng cho dự án do AI Marketing Leader phụ trách.' });
    const staffId = await this.actorStaffId(staffUser);
    if (staffId == null || staffId !== project.marketing_leader_id) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const rows = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      return this.planPg.loadRows(client, versionId);
    });
    if (planHasUnassigned(rows)) return { ok: false, errors: ['Còn dòng chưa phân công người thực hiện.'] };
    const errors = validatePlanSubmitRows(rows);
    const roleErrors = await this.planPg.withClient((client) => this.planPg.validateAssigneeRolesForSubmit(client, rows));
    const allErrors = [...errors, ...roleErrors];
    if (allErrors.length) return { ok: false, errors: allErrors };
    await this.planPg.withTransaction(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link) throw new NotFoundException({ error: 'version_not_found' });
      const v = await client.query('SELECT status FROM crm_impl_plan_versions WHERE id = $1', [versionId]);
      if (String(v.rows[0]?.status) !== 'draft') throw new BadRequestException('Bản kế hoạch không phải bản nháp.');
      await client.query(
        'UPDATE crm_impl_plans SET effective_version_id = $2, updated_at = NOW() WHERE id = $1',
        [link.plan_id, versionId],
      );
    });
    return { ok: true };
  }

  async approve(leadId: number, versionId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    await this.assertMarketingPlanGate(leadId);
    if (!(await this.isCeoOrSuperAdmin(staffUser, viaInternal))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const reviewerId = await this.actorStaffId(staffUser);
    const result = await this.planPg.withTransaction(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      const rows = await this.planPg.loadRows(client, versionId);
      const ver = await this.planPg.versionById(client, versionId);
      if (!ver) throw new NotFoundException({ error: 'version_not_found' });
      const proj = await client.query(
        `SELECT p.*, s.name AS leader_name
           FROM crm_impl_projects p
           LEFT JOIN crm_staff s ON s.id = p.marketing_leader_id
          WHERE p.id = $1`,
        [link.project_id],
      );
      const project = proj.rows[0] as Record<string, unknown>;
      const projectCode = await this.planPg.ensureProjectCode(client, link.project_id, leadId);
      const names = await client.query(`SELECT id, name FROM crm_staff WHERE id = ANY($1::bigint[])`, [
        rows.map((r) => r.assignee_staff_id).filter((id): id is number => id != null),
      ]);
      const nameMap = new Map<number, string>();
      for (const row of names.rows) nameMap.set(Number(row.id), String(row.name ?? ''));
      const xlsxRows = rows.map((r) => ({
        group_code: r.group_code ?? '',
        group_name: r.group_name ?? '',
        title: r.title,
        qty: r.qty,
        assignee_name: r.assignee_staff_id != null ? nameMap.get(r.assignee_staff_id) ?? '' : '',
        deadline: r.deadline,
        acceptance_criteria: r.acceptance_criteria,
        notes: r.notes,
      }));
      const buf = await buildImplPlanMarketingXlsx(
        {
          project_code: projectCode,
          leader_name: String(project.leader_name ?? ''),
          version_label: ver.version_label,
          status_line: 'ĐÃ CEO PHÊ DUYỆT',
        },
        xlsxRows,
      );
      const dir = join(this.dataRoot(), String(link.project_id));
      mkdirSync(dir, { recursive: true });
      const fileName = `ke-hoach-${ver.version_label.replace(/\./g, '_')}.xlsx`;
      const rel = join('impl-plans', String(link.project_id), fileName);
      const abs = join(__dirname, '..', '..', 'data', rel);
      writeFileSync(abs, buf);
      const approved = await this.planPg.approveVersion(
        client,
        versionId,
        link.plan_id,
        link.project_id,
        reviewerId,
        rel.replace(/\\/g, '/'),
      );
      if (!ver.is_change_request) {
        const reviewedAt = approved.reviewed_at ? new Date(String(approved.reviewed_at)) : new Date();
        await this.implTasks.setActivationDueOnPlanApprove(client, link.project_id, reviewedAt);
      }
      return { approved, isCr: ver.is_change_request, projectId: link.project_id };
    });
    const project = await this.planPg.projectByLeadId(leadId);
    if (project?.marketing_leader_id) {
      const uid = await this.notifications.authUserIdForStaff(project.marketing_leader_id);
      if (uid) {
        await this.notifyUsers([uid], 'CEO đã duyệt kế hoạch MKT', `Lead #${leadId} — Kế hoạch đã được duyệt.`, leadId);
      }
    }
    if (result.isCr) {
      await this.implTasks.syncAfterApprovedPlan(result.projectId, versionId, leadId);
    }
    return { version: result.approved };
  }

  async returnVersion(leadId: number, versionId: number, comment: string, staffUser?: StaffJwtPayload, viaInternal = false) {
    if (!(await this.isCeoOrSuperAdmin(staffUser, viaInternal))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    if (!String(comment ?? '').trim()) throw new BadRequestException('Vui lòng nhập lý do trả về.');
    const reviewerId = await this.actorStaffId(staffUser);
    const version = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      return this.planPg.returnVersion(client, versionId, reviewerId, comment, link.project_id);
    });
    const project = await this.planPg.projectByLeadId(leadId);
    if (project?.marketing_leader_id) {
      const uid = await this.notifications.authUserIdForStaff(project.marketing_leader_id);
      if (uid) {
        await this.notifyUsers([uid], 'CEO trả sửa kế hoạch MKT', comment.slice(0, 200), leadId);
      }
    }
    return { version };
  }

  async revise(leadId: number, versionId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    const out = await this.planPg.withTransaction(async (client) => {
      const link = await this.planPg.planByVersion(client, versionId);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      return this.planPg.reviseVersion(client, link.plan_id, versionId, staffId, link.project_id);
    });
    return { version: out.version, rows: await this.enrichRowsWithNames(out.rows) };
  }

  async changeRequest(leadId: number, reason: string, staffUser?: StaffJwtPayload, viaInternal = false) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    if (!(await this.mayEditPlan(project, staffId, viaInternal, staffUser))) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }
    if (!String(reason ?? '').trim()) throw new ForbiddenException({ error: 'reason_required' });
    const out = await this.planPg.withTransaction(async (client) => {
      const planId = await this.planPg.getPlanId(client, project.id);
      if (!planId) throw new NotFoundException({ error: 'no_plan' });
      const plan = await client.query(`SELECT effective_version_id FROM crm_impl_plans WHERE id = $1`, [planId]);
      const eff = plan.rows[0]?.effective_version_id;
      if (!eff) throw new ForbiddenException({ error: 'no_approved_plan' });
      return this.planPg.changeRequestDraft(client, planId, project.id, Number(eff), reason, staffId);
    });
    return { version: out.version, rows: await this.enrichRowsWithNames(out.rows) };
  }

  private rowMetaForScheduleExport(rows: import('./impl-plan-pg.repository').ImplPlanRowRow[]): Map<string, ScheduleExportRowMeta> {
    const codeById = new Map(rows.map((row) => [row.id, String(row.item_code ?? '').trim()]));
    const map = new Map<string, ScheduleExportRowMeta>();
    for (const row of rows) {
      const predecessor_codes = row.predecessor_row_ids
        .map((id) => codeById.get(id) ?? '')
        .filter((code) => code.length > 0);
      map.set(`id-${row.id}`, {
        key: `id-${row.id}`,
        item_code: row.item_code,
        title: row.title,
        group_code: row.group_code,
        group_name: row.group_name,
        planned_hours: Number(row.planned_hours) || 0,
        assignee_staff_id: row.assignee_staff_id,
        predecessor_codes,
      });
    }
    return map;
  }

  private async resolvePlanVersionId(leadId: number, versionId?: number): Promise<number> {
    return this.planPg.withClient(async (client) => {
      if (versionId != null && Number.isFinite(versionId) && versionId > 0) {
        const link = await this.planPg.planByVersion(client, versionId);
        if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
        return versionId;
      }
      const project = await this.planPg.projectByLeadId(leadId);
      if (!project) throw new NotFoundException({ error: 'no_project' });
      const planId = await this.planPg.getPlanId(client, project.id);
      if (!planId) throw new NotFoundException({ error: 'no_plan' });
      const plans = await client.query(`SELECT effective_version_id FROM crm_impl_plans WHERE id = $1`, [planId]);
      const effectiveId = plans.rows[0]?.effective_version_id != null ? Number(plans.rows[0].effective_version_id) : null;
      const versions = await this.planPg.listVersions(client, planId);
      const editable = await this.planPg.findEditableVersion(client, planId);
      const effective = await this.planPg.effectiveVersion(client, planId, effectiveId);
      const submitted = versions.find((v) => v.status === 'submitted') ?? null;
      const returned = versions.filter((v) => v.status === 'returned').sort((a, b) => b.id - a.id)[0] ?? null;
      const focus = editable ?? submitted ?? returned ?? effective;
      if (!focus) throw new NotFoundException({ error: 'version_not_found' });
      return focus.id;
    });
  }

  async streamScheduleXlsx(
    leadId: number,
    versionId: number | undefined,
    res: Response,
    _staffUser?: StaffJwtPayload,
    _viaInternal = false,
  ) {
    const vid = await this.resolvePlanVersionId(leadId, versionId);
    const payload = await this.planPg.withClient(async (client) => {
      const link = await this.planPg.planByVersion(client, vid);
      if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
      const ver = await this.planPg.versionById(client, vid);
      if (!ver) throw new NotFoundException({ error: 'version_not_found' });
      const rows = await this.planPg.loadRows(client, vid);
      const sources = this.proposalSourcesFromDb(rows);
      const proposal = await this.computeProposalBundle(sources);
      const projectCode = await this.planPg.ensureProjectCode(client, link.project_id, leadId);
      const leadRow = await client.query(
        `SELECT COALESCE(NULLIF(trim(full_name), ''), 'Lead #' || sqlite_lead_id::text) AS lead_name
           FROM crm_leads WHERE sqlite_lead_id = $1 LIMIT 1`,
        [leadId],
      );
      const customerName = String(leadRow.rows[0]?.lead_name ?? `Lead #${leadId}`);
      const ids = [...new Set(rows.map((r) => r.assignee_staff_id).filter((id): id is number => id != null))];
      const nameByStaffId = new Map<number, string>();
      if (ids.length) {
        const names = await client.query(`SELECT id, name FROM crm_staff WHERE id = ANY($1::bigint[])`, [ids]);
        for (const row of names.rows) nameByStaffId.set(Number(row.id), String(row.name ?? ''));
      }
      for (const slot of proposal.rows) {
        for (const pick of slot.suggested_slots) {
          if (!nameByStaffId.has(pick.staff_id)) nameByStaffId.set(pick.staff_id, pick.name);
        }
      }
      const [roleLabels, libraryStaffQtyByCode, lib] = await Promise.all([
        this.planPg.quoteRoleLabelMap(client),
        this.planPg.libraryDefaultQtyByCode(client),
        this.planPg.libraryMetaMap(client),
      ]);
      const libraryRoleByCode = new Map<string, string>();
      for (const [code, meta] of lib) {
        if (meta.quote_role_id) libraryRoleByCode.set(code, meta.quote_role_id);
      }
      const roleIds = new Set<string>();
      for (const row of sources) {
        const role = row.role_id ?? (row.item_code ? libraryRoleByCode.get(row.item_code) : null);
        if (role) roleIds.add(role);
      }
      const candidatesByRole = new Map<string, PlanProposalStaff[]>();
      const baseRanhByStaff = new Map<number, Date>();
      for (const roleId of roleIds) {
        const raw = await this.staffWorkload.assigneeCandidates(roleId, null, new Map());
        const list: PlanProposalStaff[] = raw.map((c) => ({
          staff_id: c.staff_id,
          name: c.name,
          open_task_count: c.open_task_count,
          workload_status: c.workload_status,
          ranh_tu: c.ranh_tu,
        }));
        candidatesByRole.set(roleId, list);
        for (const c of list) {
          const at = new Date(c.ranh_tu);
          if (!Number.isNaN(at.getTime())) baseRanhByStaff.set(c.staff_id, at);
        }
      }
      const booked = await loadOpenBookedByStaff(client);
      const bundle = assembleScheduleExportBundle({
        proposalInput: {
          rows: sources,
          candidatesByRole,
          baseRanhByStaff,
          existingByAssignee: booked,
          roleLabels,
          libraryStaffQtyByCode,
          libraryRoleByCode,
        },
        rowMetaByKey: this.rowMetaForScheduleExport(rows),
        nameByStaffId,
        summary: proposal.summary,
      });
      const buffer = await renderImplPlanScheduleXlsx({
        overview: {
          leadLabel: projectCode,
          customerName,
          versionLabel: ver.version_label,
        },
        proposalRows: proposal.rows,
        summary: proposal.summary,
        bundle,
        nameByStaffId,
      });
      const token = scheduleFileVersionToken(ver.version_label);
      return { buffer, filename: `tien-do-${projectCode}-v${token}.xlsx` };
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${payload.filename}"`);
    res.send(payload.buffer);
  }

  async streamXlsx(leadId: number, versionId: number, res: Response) {
    const link = await this.planPg.withClient((client) => this.planPg.planByVersion(client, versionId));
    if (!link || link.lead_id !== leadId) throw new NotFoundException({ error: 'version_not_found' });
    const ver = await this.planPg.withClient((client) => this.planPg.versionById(client, versionId));
    if (!ver?.xlsx_path) throw new NotFoundException({ error: 'xlsx_missing' });
    const abs = join(__dirname, '..', '..', 'data', ver.xlsx_path.replace(/^\//, ''));
    if (!existsSync(abs)) throw new NotFoundException({ error: 'xlsx_missing' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="ke-hoach-marketing-${ver.version_label}.xlsx"`);
    createReadStream(abs).pipe(res);
  }

  private async notifyUsers(userIds: string[], title: string, body: string, leadId: number): Promise<void> {
    for (const userId of userIds) {
      await this.notifications
        .create({
          user_id: userId,
          kind: 'lead_contract',
          title,
          body,
          link_href: `/crm/leads/${leadId}`,
          meta_json: { lead_id: leadId },
        })
        .catch(() => undefined);
    }
  }
}