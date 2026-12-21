import { emitAiImplTaskWake } from '../ai-orchestrator/ai-orchestrator.events';
import { loadOfficialMarketingPlanGate } from '../marketing-plans/marketing-plan-impl-gate.pg.util';
import { projectLedByActiveAiStaff } from './impl-ai-leader.pg.util';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createReadStream, readFileSync } from 'fs';
import { ensureUtf8Mime, isMarkdownFile, renderMarkdownHtml } from '../common/file-stream.util';
import { join } from 'path';
import type { Response } from 'express';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { ImplPlanPgRepository } from './impl-plan-pg.repository';
import { ImplTaskPgRepository } from './impl-task-pg.repository';
import {
  resolveTaskAttachmentFile,
  storeTaskAttachments,
  TaskAttachmentLimitError,
  validateTaskAttachments,
} from './impl-task-file.util';
import { businessCalendar } from '../leads-funnel/business-hours.util';
import { backfillNullTaskSchedules, loadOpenBookedByStaff } from './impl-task-schedule.pg.util';
import { isScheduleOverdue, placeTaskQueue, type ScheduledPlacement } from './impl-task-schedule.util';
import {
  assertSubmitEvidence,
  dependencyTopoIds,
  dependencyView,
  ImplSubmitEvidenceError,
  parseIdList,
  placeTasksRespectingPredecessors,
  predecessorTaskIdsForRow,
  shiftedStartAfterPredecessor,
  taskIsWaiting,
} from './impl-task-deps.util';
import {
  assigneeChanged,
  newRowsForInsert,
  overrideDueForSync,
  planRowToSourceKey,
  removedSourceKeys,
  shouldRescheduleTask,
  statusAfterAssigneeChange,
  taskNeedsFieldUpdate,
  type TaskSyncExisting,
} from './impl-task-sync.util';
import { formatImplPlanTimestamp } from './impl-plan-date.util';
import {
  mapImplTaskActivationContext,
  mapImplTaskLogRow,
  mapImplTaskSubmissionRow,
} from './impl-task-api-map.util';
import {
  acceptOverdue,
  isOnTimeVsDeadline,
  mayAcceptTask,
  mayLogProgress,
  mayReviewTask,
  maySubmitDeliverable,
  reviewOverdue,
  taskActivationDueAt,
  taskReviewDueAt,
  hoursLogStaffId,
  ImplTaskHoursError,
  requireWorkedHours,
} from './impl-task.util';

@Injectable()
export class ImplTaskService {
  constructor(
    private readonly planPg: ImplPlanPgRepository,
    private readonly taskPg: ImplTaskPgRepository,
    private readonly staffAuth: StaffAuthService,
    private readonly notifications: StaffNotificationsRepository,
  ) {}

  private dataRoot(): string {
    return join(__dirname, '..', '..', 'data');
  }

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

  private async isStaffAiAgent(client: import('pg').PoolClient, staffId: number | null | undefined): Promise<boolean> {
    if (!staffId) return false;
    try {
      const r = await client.query(
        `SELECT COALESCE(is_ai_agent, FALSE) AS flag FROM crm_staff WHERE id = $1 LIMIT 1`,
        [staffId],
      );
      return r.rows[0]?.flag === true;
    } catch {
      return false;
    }
  }

  private async notifyCeos(client: import('pg').PoolClient, title: string, body: string, leadId: number): Promise<void> {
    try {
      const r = await client.query(
        `SELECT u.id
           FROM staff_users u
           JOIN crm_positions p ON p.id = u.position_id
          WHERE u.active IS TRUE
            AND lower(trim(p.code)) = 'ceo'`,
      );
      for (const row of r.rows) {
        const uid = String(row.id ?? '').trim();
        if (!uid) continue;
        await this.notifications
          .create({
            user_id: uid,
            kind: 'lead_contract',
            title,
            body,
            link_href: `/crm/leads/${leadId}`,
            meta_json: { lead_id: leadId, ceo_task_review: true },
          })
          .catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  }

  private async notifyStaff(staffId: number, title: string, body: string, leadId: number): Promise<void> {
    const uid = await this.notifications.authUserIdForStaff(staffId);
    if (!uid) return;
    await this.notifications
      .create({
        user_id: uid,
        kind: 'lead_contract',
        title,
        body,
        link_href: `/crm/leads/${leadId}`,
        meta_json: { lead_id: leadId },
      })
      .catch(() => undefined);
  }

  private async projectContext(leadId: number) {
    const project = await this.planPg.projectByLeadId(leadId);
    if (!project) return null;
    return project;
  }

  async listForLead(leadId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    const project = await this.projectContext(leadId);
    if (!project) return { project: null, tasks: [], capabilities: {}, activation_sla: { state: 'n/a', due_at: null } };
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const isLeader = staffId != null && project.marketing_leader_id === staffId;
    const now = new Date();

    const bundle = await this.taskPg.withClient(async (client) => {
      await backfillNullTaskSchedules(client, now);
      const proj = await client.query(
        `SELECT tasks_activated_at, activation_due_at FROM crm_impl_projects WHERE id = $1`,
        [project.id],
      );
      const tasks = await this.taskPg.loadTasksByProject(client, project.id);
      const taskIds = tasks.map((t) => t.id);
      const logs =
        taskIds.length > 0
          ? (
              await client.query(
                `SELECT l.id, l.task_id, l.staff_id, l.log_type, l.hours::float8 AS hours, l.note, l.url,
                        l.file_name, l.file_path, l.created_at, s.name AS staff_name
                   FROM crm_impl_task_logs l
                   LEFT JOIN crm_staff s ON s.id = l.staff_id
                  WHERE l.task_id = ANY($1::bigint[])
                  ORDER BY l.created_at ASC`,
                [taskIds],
              )
            ).rows
          : [];
      const subs =
        taskIds.length > 0
          ? (
              await client.query(
                `SELECT * FROM crm_impl_task_submissions WHERE task_id = ANY($1::bigint[]) ORDER BY version_no`,
                [taskIds],
              )
            ).rows
          : [];
      const planState = await client.query(
        `SELECT pl.effective_version_id, v.reviewed_at, v.status
           FROM crm_impl_plans pl
           LEFT JOIN crm_impl_plan_versions v ON v.id = pl.effective_version_id
          WHERE pl.project_id = $1`,
        [project.id],
      );
      const baseline = await client.query(
        `SELECT v.reviewed_at
           FROM crm_impl_plan_versions v
           JOIN crm_impl_plans pl ON pl.id = v.plan_id
          WHERE pl.project_id = $1
            AND v.status = 'approved'
            AND COALESCE(v.is_change_request, FALSE) IS NOT TRUE
          ORDER BY v.reviewed_at ASC NULLS LAST, v.id ASC
          LIMIT 1`,
        [project.id],
      );
      return {
        proj: proj.rows[0],
        tasks,
        logs,
        subs,
        planState: planState.rows[0],
        baselineReviewedAt: baseline.rows[0]?.reviewed_at ?? null,
      };
    });

    const mappedProject = mapImplTaskActivationContext(now, {
      activation_due_at: bundle.proj?.activation_due_at,
      tasks_activated_at: bundle.proj?.tasks_activated_at,
      baselineReviewedAt: bundle.baselineReviewedAt,
      effectiveReviewedAt: bundle.planState?.reviewed_at,
      effectiveStatus: bundle.planState?.status,
    });
    const hasApproved = bundle.planState?.effective_version_id != null && bundle.planState?.status === 'approved';
    const activated = bundle.proj?.tasks_activated_at != null;

    const staffIds = [...new Set(bundle.tasks.map((t) => t.assignee_staff_id).filter((id): id is number => id != null))];
    const { nameMap, aiMap, leaderIsAi } = await this.taskPg.withClient(async (client) => {
      const nm = new Map<number, string>();
      const am = new Map<number, boolean>();
      const allIds = [...new Set([...staffIds, ...(project.marketing_leader_id ? [project.marketing_leader_id] : [])])];
      if (allIds.length) {
        const r = await client.query(
          `SELECT id, name, COALESCE(is_ai_agent, FALSE) AS is_ai_agent FROM crm_staff WHERE id = ANY($1::bigint[])`,
          [allIds],
        ).catch(async () => client.query(`SELECT id, name, FALSE AS is_ai_agent FROM crm_staff WHERE id = ANY($1::bigint[])`, [allIds]));
        for (const row of r.rows) {
          nm.set(Number(row.id), String(row.name ?? ''));
          am.set(Number(row.id), row.is_ai_agent === true);
        }
      }
      return { nameMap: nm, aiMap: am, leaderIsAi: project.marketing_leader_id != null && am.get(project.marketing_leader_id) === true };
    });

    const taskById = new Map(
      bundle.tasks.map((task) => [
        task.id,
        {
          status: task.status,
          scheduled_due_at: task.scheduled_due_at,
          deadline: task.deadline,
          completed_at: task.completed_at,
        },
      ]),
    );
    const enriched = bundle.tasks.map((t) => {
      const myTask = staffId != null && t.assignee_staff_id === staffId;
      const pendingSub = bundle.subs
        .filter((s) => Number(s.task_id) === t.id)
        .find((s) => String(s.review_status) === 'pending');
      const deps = dependencyView(now, t, taskById);
      return {
        ...t,
        assignee_name: t.assignee_staff_id != null ? nameMap.get(t.assignee_staff_id) ?? '' : '',
        assignee_is_ai: t.assignee_staff_id != null ? aiMap.get(t.assignee_staff_id) === true : false,
        logs: bundle.logs.filter((l) => Number(l.task_id) === t.id).map((l) => mapImplTaskLogRow(l)),
        submissions: bundle.subs.filter((s) => Number(s.task_id) === t.id).map((s) => mapImplTaskSubmissionRow(s)),
        waiting: deps.waiting,
        late_risk: deps.late_risk,
        schedule_overdue: isScheduleOverdue(now, t.status, t.scheduled_due_at, t.deadline),
        accept_overdue: acceptOverdue(now, t.status, t.accept_due_at, t.accepted_at),
        review_overdue: pendingSub
          ? reviewOverdue(
              now,
              String(pendingSub.review_status),
              formatImplPlanTimestamp(pendingSub.review_due_at),
            )
          : false,
          capabilities: {
          can_accept: myTask && mayAcceptTask(t.status) && !deps.waiting,
          can_log: myTask && mayLogProgress(t.status),
          can_submit: myTask && maySubmitDeliverable(t.status),
          can_review: (leaderIsAi ? isCeo : isLeader || isCeo) && mayReviewTask(t.status),
          can_reassign: (isCeo || (!leaderIsAi && isLeader)) && !['HOAN_THANH', 'HUY'].includes(t.status),
        },
      };
    });

    return {
      project: {
        id: project.id,
        status: project.status,
        leader_is_ai: leaderIsAi,
        reviewer_role: leaderIsAi ? 'CEO' : 'Leader',
        tasks_activated_at: mappedProject.tasks_activated_at,
        activation_due_at: mappedProject.activation_due_at,
      },
      tasks: enriched,
      activation_sla: mappedProject.activation_sla,
      capabilities: {
        can_activate: (isLeader || isCeo) && hasApproved && !activated,
      },
    };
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

  async activate(leadId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    await this.assertMarketingPlanGate(leadId);
    const project = await this.projectContext(leadId);
    if (!project) throw new NotFoundException({ error: 'no_project' });
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    if (!isCeo && (staffId == null || staffId !== project.marketing_leader_id)) {
      throw new ForbiddenException({ error: 'missing_cap' });
    }

    const created = await this.taskPg.withTransaction(async (client) => {
      const lock = await client.query(
        `SELECT id, tasks_activated_at, status FROM crm_impl_projects WHERE id = $1 FOR UPDATE`,
        [project.id],
      );
      const prow = lock.rows[0];
      if (!prow) throw new NotFoundException({ error: 'no_project' });
      if (prow.tasks_activated_at) throw new BadRequestException('Việc đã được kích hoạt.');

      const plan = await client.query(
        `SELECT pl.id AS plan_id, pl.effective_version_id
           FROM crm_impl_plans pl
          WHERE pl.project_id = $1`,
        [project.id],
      );
      const eff = plan.rows[0]?.effective_version_id;
      const ver = eff
        ? await client.query(`SELECT id, status, reviewed_at FROM crm_impl_plan_versions WHERE id = $1`, [eff])
        : null;
      const effStatus = String(ver?.rows[0]?.status ?? '');
      // AI fast path: on a project led by an active AI staff member, the AI-prepared draft plan may be activated
      // directly. The draft stays 'draft' (no reviewed_by / CEO approver is recorded); the AI actor is the caller.
      const aiPreparedDraft = effStatus === 'draft' && (await projectLedByActiveAiStaff(client, leadId));
      if (!eff) {
        throw new BadRequestException(
          (await projectLedByActiveAiStaff(client, leadId)) ? 'Chưa có kế hoạch Triển khai.' : 'Chưa có kế hoạch CEO duyệt.',
        );
      }
      if (effStatus !== 'approved' && !aiPreparedDraft) throw new BadRequestException('Kế hoạch chưa được duyệt.');

      const rows = await this.planPg.loadRows(client, Number(eff));
      const now = new Date();
      await backfillNullTaskSchedules(client, now);
      const booked = await loadOpenBookedByStaff(client);
      const placements = placeTasksRespectingPredecessors(
        now,
        booked,
        rows.map(queueTaskFromRow),
        businessCalendar('marketing'),
      );
      const slotById = new Map(placements.map((slot) => [slot.id, slot]));
      const tasks = [];
      const scheduleWarnings: string[] = [];
      for (const row of rows) {
        const slot = slotById.get(String(row.id)) ?? null;
        if (slot?.warning) scheduleWarnings.push(slot.warning);
        tasks.push(await this.taskPg.insertTaskFromPlanRow(client, project.id, Number(eff), row, staffId, now, slot));
      }
      await writeTaskPredecessors(client, rows, tasks);
      const actIso = now.toISOString();
      await client.query(
        `UPDATE crm_impl_projects
            SET status = 'DANG_TRIEN_KHAI',
                tasks_activated_at = $2::timestamptz,
                updated_at = NOW()
          WHERE id = $1`,
        [project.id, actIso],
      );
      return { tasks, count: tasks.length, scheduleWarnings };
    });

    const activationSla = await this.taskPg.withClient(async (client) => {
      const r = await client.query(`SELECT activation_due_at, tasks_activated_at FROM crm_impl_projects WHERE id = $1`, [
        project.id,
      ]);
      const baseline = await client.query(
        `SELECT v.reviewed_at
           FROM crm_impl_plan_versions v
           JOIN crm_impl_plans pl ON pl.id = v.plan_id
          WHERE pl.project_id = $1
            AND v.status = 'approved'
            AND COALESCE(v.is_change_request, FALSE) IS NOT TRUE
          ORDER BY v.reviewed_at ASC NULLS LAST, v.id ASC
          LIMIT 1`,
        [project.id],
      );
      const planState = await client.query(
        `SELECT v.reviewed_at, v.status
           FROM crm_impl_plans pl
           LEFT JOIN crm_impl_plan_versions v ON v.id = pl.effective_version_id
          WHERE pl.project_id = $1`,
        [project.id],
      );
      const nowAct = new Date();
      return mapImplTaskActivationContext(nowAct, {
        activation_due_at: r.rows[0]?.activation_due_at,
        tasks_activated_at: r.rows[0]?.tasks_activated_at,
        baselineReviewedAt: baseline.rows[0]?.reviewed_at,
        effectiveReviewedAt: planState.rows[0]?.reviewed_at,
        effectiveStatus: planState.rows[0]?.status,
      }).activation_sla;
    });

    for (const t of created.tasks) {
      if (t.assignee_staff_id) {
        await this.notifyStaff(
          t.assignee_staff_id,
          'Có việc triển khai mới',
          `Bạn được giao: ${t.title}`,
          leadId,
        );
      }
    }

    return {
      activated: true,
      task_count: created.count,
      activation_sla: activationSla,
      schedule_warnings: [...new Set(created.scheduleWarnings)],
    };
  }

  async syncAfterApprovedPlan(projectId: number, versionId: number, leadId: number): Promise<void> {
    await this.taskPg.withTransaction(async (client) => {
      const p = await client.query(`SELECT tasks_activated_at FROM crm_impl_projects WHERE id = $1`, [projectId]);
      if (!p.rows[0]?.tasks_activated_at) return;

      const approvedRows = await this.planPg.loadRows(client, versionId);
      const activeKeys = new Set(approvedRows.map((r) => planRowToSourceKey(r)));
      const existing = (await this.taskPg.loadTasksByProject(client, projectId)) as TaskSyncExisting[];
      const now = new Date();
      const pendingReschedule: Array<{ task: TaskSyncExisting; row: (typeof approvedRows)[number] }> = [];

      for (const row of approvedRows) {
        const sk = planRowToSourceKey(row);
        const task = existing.find((t) => t.source_key === sk);
        if (!task) continue;
        if (task.status === 'HOAN_THANH' || task.status === 'HUY') continue;
        if (!taskNeedsFieldUpdate(task, row)) continue;

        if (assigneeChanged(task, row)) {
          const next = statusAfterAssigneeChange(now);
          await client.query(
            `UPDATE crm_impl_tasks
                SET assignee_staff_id = $2,
                    deadline = $3::date,
                    planned_hours = $4,
                    acceptance_criteria = $5,
                    notes = $6,
                    title = $7,
                    qty = $8,
                    role_id = $9,
                    plan_row_id = $10,
                    plan_version_id = $11,
                    status = $12,
                    accept_due_at = $13,
                    accepted_at = NULL,
                    accept_overdue_warned_at = NULL,
                    updated_at = NOW()
              WHERE id = $1`,
            [
              task.id,
              row.assignee_staff_id,
              row.deadline,
              row.planned_hours,
              row.acceptance_criteria,
              row.notes,
              row.title,
              row.qty,
              row.role_id,
              row.id,
              versionId,
              next.status,
              next.accept_due_at.toISOString(),
            ],
          );
          if (row.assignee_staff_id) {
            await this.notifyStaff(row.assignee_staff_id, 'Việc được giao lại', row.title, leadId);
          }
        } else {
          await client.query(
            `UPDATE crm_impl_tasks
                SET deadline = $2::date,
                    planned_hours = $3,
                    acceptance_criteria = $4,
                    notes = $5,
                    title = $6,
                    qty = $7,
                    role_id = $8,
                    plan_row_id = $9,
                    plan_version_id = $10,
                    updated_at = NOW()
              WHERE id = $1`,
            [
              task.id,
              row.deadline,
              row.planned_hours,
              row.acceptance_criteria,
              row.notes,
              row.title,
              row.qty,
              row.role_id,
              row.id,
              versionId,
            ],
          );
        }
        if (shouldRescheduleTask(task, row)) pendingReschedule.push({ task, row });
      }

      const fresh = newRowsForInsert(existing, approvedRows);
      const freshSlots = new Map<string, ScheduledPlacement>();
      const freshIds = new Set(fresh.map((row) => row.id));
      const existingBySource = new Map(existing.map((task) => [task.source_key, task]));
      if (fresh.length) {
        const booked = await loadOpenBookedByStaff(client);
        const queue = fresh.map((row) => {
          const base = queueTaskFromRow(row);
          return {
            ...base,
            predecessorIds: (row.predecessor_row_ids ?? []).filter((id) => freshIds.has(id)).map(String),
            notBefore: existingPredecessorPin(row, approvedRows, existingBySource),
          };
        });
        for (const slot of placeTasksRespectingPredecessors(now, booked, queue, businessCalendar('marketing'))) {
          freshSlots.set(slot.id, slot);
        }
      }
      for (const insRow of fresh) {
        const ins = await this.taskPg.insertTaskFromPlanRow(
          client,
          projectId,
          versionId,
          insRow,
          null,
          now,
          freshSlots.get(String(insRow.id)) ?? null,
        );
        if (ins.assignee_staff_id) {
          await this.notifyStaff(ins.assignee_staff_id, 'Có việc triển khai mới', ins.title, leadId);
        }
      }

      for (const gone of removedSourceKeys(activeKeys, existing)) {
        if (gone.status === 'HOAN_THANH' || gone.status === 'HUY') continue;
        await client.query(`UPDATE crm_impl_tasks SET status = 'HUY', updated_at = NOW() WHERE id = $1`, [gone.id]);
      }

      const linked = await this.taskPg.loadTasksByProject(client, projectId);
      await writeTaskPredecessors(client, approvedRows, linked);
      const rescheduleOrder = dependencyTopoIds(
        pendingReschedule.map((item) => ({
          id: String(item.row.id),
          preds: (item.row.predecessor_row_ids ?? []).map(String),
          sortOrder: item.row.sort_order,
        })),
      );
      const rescheduleByRow = new Map(pendingReschedule.map((item) => [String(item.row.id), item]));
      for (const rowId of rescheduleOrder) {
        const item = rescheduleByRow.get(rowId);
        if (!item) continue;
        await this.rescheduleOne(client, item.task, item.row, now);
      }
      await shiftUnacceptedStarts(client, projectId);
    });
  }

  async setActivationDueOnPlanApprove(client: import('pg').PoolClient, projectId: number, reviewedAt: Date): Promise<void> {
    const due = taskActivationDueAt(reviewedAt);
    await client.query(
      `UPDATE crm_impl_projects SET activation_due_at = $2, updated_at = NOW() WHERE id = $1`,
      [projectId, due.toISOString()],
    );
  }

  async accept(taskId: number, staffUser?: StaffJwtPayload, viaInternal = false) {
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const now = new Date();
    return this.taskPg.withTransaction(async (client) => {
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      if (!mayAcceptTask(task.status)) throw new BadRequestException('Không thể nhận việc ở trạng thái hiện tại.');
      if (!isCeo && (staffId == null || staffId !== task.assignee_staff_id)) {
        throw new ForbiddenException({ error: 'missing_cap' });
      }
      if (await predecessorsStillOpen(client, task.predecessor_task_ids)) {
        throw new BadRequestException('Chưa xong việc trước.');
      }
      const r = await client.query(
        `UPDATE crm_impl_tasks
            SET status = 'DANG_THUC_HIEN', accepted_at = $2, updated_at = NOW()
          WHERE id = $1 AND status = 'CHO_NHAN'
          RETURNING *`,
        [taskId, now.toISOString()],
      );
      if (!r.rows[0]) throw new BadRequestException('Không nhận được việc.');
      const row = r.rows[0];
      const mapped = { ...task, status: 'DANG_THUC_HIEN', accepted_at: now.toISOString() };
      return {
        task: mapped,
        accept_overdue: acceptOverdue(now, 'DANG_THUC_HIEN', task.accept_due_at, now.toISOString()),
      };
    });
  }

  async addLog(
    taskId: number,
    body: {
      log_type: string;
      hours?: number;
      note?: string;
      url?: string;
      attachments?: Array<{ name?: string; mime?: string; data_base64?: string; url?: string }>;
    },
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const logType = String(body.log_type ?? '').trim();
    if (!['progress', 'hours', 'blocker', 'link', 'attachment'].includes(logType)) {
      throw new BadRequestException('log_type không hợp lệ.');
    }
    try {
      validateTaskAttachments(body.attachments);
    } catch (err) {
      if (err instanceof TaskAttachmentLimitError) throw new BadRequestException(err.message);
      throw err;
    }
    return this.taskPg.withTransaction(async (client) => {
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      if (!isCeo && staffId !== task.assignee_staff_id) throw new ForbiddenException({ error: 'missing_cap' });
      if (!mayLogProgress(task.status)) throw new BadRequestException('Không ghi tiến độ ở trạng thái này.');

      const stored = storeTaskAttachments(this.dataRoot(), taskId, body.attachments);
      const hoursAdd = logType === 'hours' ? Number(body.hours) || 0 : 0;
      if (logType === 'blocker') {
        const note = String(body.note ?? '').trim();
        await client.query(`UPDATE crm_impl_tasks SET blocker = $2, updated_at = NOW() WHERE id = $1`, [
          taskId,
          note || null,
        ]);
      }
      if (hoursAdd > 0) {
        await client.query(
          `UPDATE crm_impl_tasks SET actual_hours = COALESCE(actual_hours, 0) + $2, updated_at = NOW() WHERE id = $1`,
          [taskId, hoursAdd],
        );
      }
      const att = stored[0];
      await client.query(
        `INSERT INTO crm_impl_task_logs (task_id, staff_id, log_type, hours, note, url, file_name, file_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          taskId,
          staffId,
          logType,
          hoursAdd > 0 ? hoursAdd : null,
          body.note != null ? String(body.note).slice(0, 4000) : null,
          body.url != null ? String(body.url).slice(0, 2000) : null,
          att?.name ?? null,
          att?.path ?? null,
        ],
      );
      return { ok: true };
    });
  }

  async submit(
    taskId: number,
    body: {
      evidence_note?: string;
      evidence_links?: string[];
      hours?: number;
      note?: string;
      url?: string;
      attachments?: Array<{ name?: string; mime?: string; data_base64?: string; url?: string }>;
    },
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    let hours: number;
    try {
      hours = requireWorkedHours(body.hours);
    } catch (err) {
      if (err instanceof ImplTaskHoursError) {
        throw new BadRequestException({ error: err.message, message: err.message });
      }
      throw err;
    }
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const now = new Date();
    try {
      validateTaskAttachments(body.attachments);
    } catch (err) {
      if (err instanceof TaskAttachmentLimitError) throw new BadRequestException(err.message);
      throw err;
    }
    let evidence: { note: string; links: string[] };
    try {
      evidence = assertSubmitEvidence(body);
    } catch (err) {
      if (err instanceof ImplSubmitEvidenceError) {
        throw new BadRequestException({ error: err.message, message: err.message });
      }
      throw err;
    }
    return this.taskPg.withTransaction(async (client) => {
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      if (!isCeo && staffId !== task.assignee_staff_id) throw new ForbiddenException({ error: 'missing_cap' });
      if (!maySubmitDeliverable(task.status)) throw new BadRequestException('Không thể nộp sản phẩm.');

      const ver = await client.query(
        `SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM crm_impl_task_submissions WHERE task_id = $1`,
        [taskId],
      );
      const versionNo = Number(ver.rows[0]?.next ?? 1);
      const stored = storeTaskAttachments(this.dataRoot(), taskId, body.attachments);
      const reviewDue = taskReviewDueAt(now);
      const links = evidence.links;

      const priorCount = await client.query(
        `SELECT COUNT(*)::int AS c FROM crm_impl_task_submissions WHERE task_id = $1`,
        [taskId],
      );
      const isFirst = Number(priorCount.rows[0]?.c ?? 0) === 0;

      const ins = await client.query(
        `INSERT INTO crm_impl_task_submissions
           (task_id, version_no, submitted_by, submitted_at, evidence_note, evidence_links, attachments,
            review_due_at, review_status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'pending')
         RETURNING *`,
        [
          taskId,
          versionNo,
          staffId,
          now.toISOString(),
          evidence.note,
          JSON.stringify(links),
          JSON.stringify(stored),
          reviewDue.toISOString(),
        ],
      );

      const firstOnTime = isOnTimeVsDeadline(now, task.deadline, task.scheduled_due_at);
      const kpiUpdate: string[] = [];
      const params: unknown[] = [taskId, hours];
      if (isFirst && firstOnTime != null) {
        kpiUpdate.push(`kpi_first_submit_on_time = $${params.length + 1}`);
        params.push(firstOnTime);
      }
      const logStaff = hoursLogStaffId(task.assignee_staff_id, staffId);
      await client.query(
        `INSERT INTO crm_impl_task_logs (task_id, staff_id, log_type, hours, note, url)
         VALUES ($1, $2, 'hours', $3, $4, $5)`,
        [
          taskId,
          logStaff,
          hours,
          body.note != null ? String(body.note).slice(0, 4000) : null,
          body.url != null ? String(body.url).slice(0, 2000) : null,
        ],
      );
      await client.query(
        `UPDATE crm_impl_tasks
            SET status = 'CHO_NGHIEM_THU',
                actual_hours = COALESCE(actual_hours, 0) + $2,
                updated_at = NOW()${kpiUpdate.length ? `, ${kpiUpdate.join(', ')}` : ''}
          WHERE id = $1`,
        params,
      );

      const proj = await client.query(
        `SELECT p.lead_id, p.marketing_leader_id FROM crm_impl_projects p
           JOIN crm_impl_tasks t ON t.project_id = p.id WHERE t.id = $1`,
        [taskId],
      );
      const leadId = Number(proj.rows[0]?.lead_id);
      const leaderId = proj.rows[0]?.marketing_leader_id != null ? Number(proj.rows[0].marketing_leader_id) : null;
      const leaderIsAi = await this.isStaffAiAgent(client, leaderId);
      if (leaderIsAi) {
        await this.notifyCeos(
          client,
          'Nộp sản phẩm chờ CEO nghiệm thu (Leader là AI)',
          `Lead #${leadId} — ${task.title}`,
          leadId,
        );
      } else if (leaderId) {
        await this.notifyStaff(leaderId, 'Nộp sản phẩm chờ nghiệm thu', task.title, leadId);
      }

      return { submission: mapImplTaskSubmissionRow(ins.rows[0]), version_no: versionNo };
    });
  }

  async review(
    taskId: number,
    submissionId: number,
    decision: 'accept' | 'return',
    reason: string | undefined,
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    if (decision === 'return' && !String(reason ?? '').trim()) {
      throw new BadRequestException('Vui lòng nhập lý do trả về.');
    }
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const now = new Date();
    return this.taskPg.withTransaction(async (client) => {
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      const sub = await client.query(`SELECT * FROM crm_impl_task_submissions WHERE id = $1 AND task_id = $2`, [
        submissionId,
        taskId,
      ]);
      if (!sub.rows[0]) throw new NotFoundException({ error: 'submission_not_found' });

      if (await this.isStaffAiAgent(client, staffId)) {
        throw new ForbiddenException({
          error: 'ai_cannot_approve',
          message: 'Nhân sự AI không được duyệt/nghiệm thu công việc — CEO sẽ nghiệm thu.',
        });
      }
      const proj = await client.query(
        `SELECT lead_id, marketing_leader_id FROM crm_impl_projects WHERE id = $1`,
        [task.project_id],
      );
      const leaderId = proj.rows[0]?.marketing_leader_id != null ? Number(proj.rows[0].marketing_leader_id) : null;
      const leaderIsAi = await this.isStaffAiAgent(client, leaderId);
      if (leaderIsAi) {
        if (!isCeo) {
          throw new ForbiddenException({
            error: 'ceo_review_required',
            message: 'Dự án có Marketing Leader là AI — chỉ CEO được nghiệm thu công việc.',
          });
        }
      } else if (!isCeo && staffId !== leaderId) {
        throw new ForbiddenException({ error: 'missing_cap' });
      }
      if (!mayReviewTask(task.status)) throw new BadRequestException('Không duyệt được ở trạng thái này.');

      if (decision === 'return') {
        await client.query(
          `UPDATE crm_impl_task_submissions
              SET review_status = 'returned', reviewed_by = $2, reviewed_at = $3, return_reason = $4
            WHERE id = $1`,
          [submissionId, staffId, now.toISOString(), String(reason).slice(0, 2000)],
        );
        const hadPriorReturn = await client.query(
          `SELECT 1 FROM crm_impl_task_submissions WHERE task_id = $1 AND review_status = 'returned' AND id <> $2 LIMIT 1`,
          [taskId, submissionId],
        );
        const kpiFirstPass = hadPriorReturn.rows.length === 0 ? 'FALSE' : null;
        await client.query(
          `UPDATE crm_impl_tasks
              SET status = 'CAN_SUA',
                  blocker = NULL,
                  kpi_first_review_pass = CASE WHEN $2::boolean IS NOT NULL THEN $2 ELSE kpi_first_review_pass END,
                  updated_at = NOW()
            WHERE id = $1`,
          [taskId, kpiFirstPass],
        );
        emitAiImplTaskWake({ taskId, reason: 'returned_for_revision' });
        return { decision: 'return' };
      }

      const submittedIso = formatImplPlanTimestamp(sub.rows[0].submitted_at);
      const submittedAt = submittedIso ? new Date(submittedIso) : new Date(NaN);
      const onTime = isOnTimeVsDeadline(submittedAt, task.deadline, task.scheduled_due_at);
      await client.query(
        `UPDATE crm_impl_task_submissions
            SET review_status = 'accepted', reviewed_by = $2, reviewed_at = $3
          WHERE id = $1`,
        [submissionId, staffId, now.toISOString()],
      );
      await client.query(
        `UPDATE crm_impl_tasks
            SET status = 'HOAN_THANH',
                completed_at = $2,
                kpi_first_review_pass = COALESCE(kpi_first_review_pass, TRUE),
                kpi_accepted_on_time = $3,
                updated_at = NOW()
          WHERE id = $1`,
        [taskId, now.toISOString(), onTime],
      );
      await shiftDependentsOf(client, taskId, now);
      return { decision: 'accept' };
    });
  }

  /** Human-only reassign for a Triển khai task (blocked for AI actors). Clears AI handoff blocker. */
  async reassign(
    taskId: number,
    newAssigneeStaffId: number,
    reason: string | undefined,
    staffUser?: StaffJwtPayload,
    viaInternal = false,
  ) {
    if (!Number.isFinite(newAssigneeStaffId) || newAssigneeStaffId <= 0) {
      throw new BadRequestException('Chọn nhân sự nhận việc hợp lệ.');
    }
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    return this.taskPg.withTransaction(async (client) => {
      if (await this.isStaffAiAgent(client, staffId)) {
        throw new ForbiddenException({
          error: 'ai_cannot_reassign',
          message: 'Nhân sự AI không được chuyển giao người thực hiện công việc.',
        });
      }
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      if (['HOAN_THANH', 'HUY'].includes(task.status)) {
        throw new BadRequestException('Không thể chuyển giao công việc đã hoàn thành hoặc đã hủy.');
      }
      const proj = await client.query(
        `SELECT lead_id, marketing_leader_id FROM crm_impl_projects WHERE id = $1`,
        [task.project_id],
      );
      const leadId = Number(proj.rows[0]?.lead_id ?? 0);
      const leaderId = proj.rows[0]?.marketing_leader_id != null ? Number(proj.rows[0].marketing_leader_id) : null;
      const leaderIsAi = await this.isStaffAiAgent(client, leaderId);
      if (!isCeo && (leaderIsAi || staffId !== leaderId)) {
        throw new ForbiddenException({ error: 'missing_cap', message: 'Chỉ CEO hoặc Marketing Leader (người) được chuyển giao việc.' });
      }
      const target = await client.query(
        `SELECT id, name, COALESCE(is_ai_agent, FALSE) AS is_ai_agent FROM crm_staff WHERE id = $1 AND active IS TRUE LIMIT 1`,
        [newAssigneeStaffId],
      );
      if (!target.rows[0]) throw new BadRequestException('Nhân sự được giao không tồn tại hoặc đã nghỉ.');
      const nextStatus = ['DANG_THUC_HIEN', 'CAN_SUA'].includes(task.status) ? 'CHO_NHAN' : task.status;
      await client.query(
        `UPDATE crm_impl_tasks
            SET assignee_staff_id = $2,
                status = $3,
                blocker = NULL,
                accepted_at = CASE WHEN $3 = 'CHO_NHAN' THEN NULL ELSE accepted_at END,
                updated_at = NOW()
          WHERE id = $1`,
        [taskId, newAssigneeStaffId, nextStatus],
      );
      const note = `Chuyển giao việc cho ${String(target.rows[0].name ?? '#' + newAssigneeStaffId)}${reason?.trim() ? ': ' + reason.trim().slice(0, 500) : ''}`;
      await client.query(
        `INSERT INTO crm_impl_task_logs (task_id, staff_id, log_type, note) VALUES ($1, $2, 'note', $3)`,
        [taskId, staffId, note],
      );
      if (target.rows[0].is_ai_agent !== true && leadId > 0) {
        await this.notifyStaff(newAssigneeStaffId, 'Được chuyển giao công việc Triển khai', `Lead #${leadId} — ${task.title}`, leadId);
      }
      return {
        task_id: taskId,
        assignee_staff_id: newAssigneeStaffId,
        assignee_name: String(target.rows[0].name ?? ''),
        assignee_is_ai: target.rows[0].is_ai_agent === true,
        status: nextStatus,
      };
    });
  }

  async mine(staffUser?: StaffJwtPayload, viaInternal = false) {
    const staffId = await this.actorStaffId(staffUser);
    if (!staffId && !viaInternal) return { tasks: [] };
    if (!staffId) return { tasks: [] };
    const now = new Date();
    const loaded = await this.taskPg.withClient(async (client) => {
      await backfillNullTaskSchedules(client, now);
      const r = await client.query(
        `SELECT t.*,
                pr.project_code,
                pr.lead_id,
                COALESCE(NULLIF(trim(l.full_name), ''), 'Lead #' || l.sqlite_lead_id::text) AS lead_name,
                pend.review_due_at AS pending_review_due_at,
                pend.review_status AS pending_review_status
           FROM crm_impl_tasks t
           JOIN crm_impl_projects pr ON pr.id = t.project_id
           LEFT JOIN crm_leads l ON l.sqlite_lead_id = pr.lead_id
           LEFT JOIN LATERAL (
             SELECT s.review_due_at, s.review_status
               FROM crm_impl_task_submissions s
              WHERE s.task_id = t.id AND s.review_status = 'pending'
              ORDER BY s.version_no DESC
              LIMIT 1
           ) pend ON TRUE
          WHERE t.assignee_staff_id = $1
            AND t.status <> 'HUY'
          ORDER BY t.deadline NULLS LAST, t.id`,
        [staffId],
      );
      const predIds = [...new Set(r.rows.flatMap((row) => parseIdList(row.predecessor_task_ids)))];
      const preds = predIds.length
        ? (
            await client.query(
              `SELECT id, status, scheduled_due_at, deadline, completed_at
                 FROM crm_impl_tasks
                WHERE id = ANY($1::bigint[])`,
              [predIds],
            )
          ).rows
        : [];
      return { rows: r.rows, preds };
    });
    const predById = new Map(
      loaded.preds.map((row) => [
        Number(row.id),
        {
          status: String(row.status ?? ''),
          scheduled_due_at: formatImplPlanTimestamp(row.scheduled_due_at),
          deadline: formatDeadline(row.deadline),
          completed_at: formatImplPlanTimestamp(row.completed_at),
        },
      ]),
    );
    return {
      tasks: loaded.rows.map((row) => {
        const status = String(row.status);
        const scheduledStart = formatImplPlanTimestamp(row.scheduled_start_at);
        const deps = dependencyView(
          now,
          {
            status,
            scheduled_start_at: scheduledStart,
            deadline: formatDeadline(row.deadline),
            predecessor_task_ids: parseIdList(row.predecessor_task_ids),
          },
          predById,
        );
        const t = {
          id: Number(row.id),
          status,
          title: String(row.title),
          deadline: formatDeadline(row.deadline),
          activated_at: formatImplPlanTimestamp(row.activated_at),
          scheduled_start_at: scheduledStart,
          scheduled_due_at: formatImplPlanTimestamp(row.scheduled_due_at),
          waiting: deps.waiting,
          late_risk: deps.late_risk,
          predecessor_task_ids: parseIdList(row.predecessor_task_ids),
          schedule_overdue: isScheduleOverdue(
            now,
            status,
            formatImplPlanTimestamp(row.scheduled_due_at),
            formatDeadline(row.deadline),
          ),
          planned_hours: row.planned_hours != null ? Number(row.planned_hours) : null,
          actual_hours: Number(row.actual_hours ?? 0),
          lead_id: Number(row.lead_id),
          lead_name: String(row.lead_name ?? ''),
          project_code: row.project_code != null ? String(row.project_code) : null,
          accept_overdue: acceptOverdue(
            now,
            status,
            formatImplPlanTimestamp(row.accept_due_at),
            formatImplPlanTimestamp(row.accepted_at),
          ),
          review_overdue: reviewOverdue(
            now,
            row.pending_review_status != null ? String(row.pending_review_status) : 'none',
            formatImplPlanTimestamp(row.pending_review_due_at),
          ),
          capabilities: {
            can_accept: mayAcceptTask(status) && !deps.waiting,
            can_log: mayLogProgress(status),
            can_submit: maySubmitDeliverable(status),
          },
        };
        return t;
      }),
    };
  }

  private async rescheduleOne(
    client: import('pg').PoolClient,
    task: TaskSyncExisting,
    row: import('./impl-plan-pg.repository').ImplPlanRowRow,
    now: Date,
  ): Promise<void> {
    const booked = await loadOpenBookedByStaff(client, task.id);
    const pin = await latestPredecessorFinish(client, task.id);
    const [slot] = placeTaskQueue(
      now,
      booked,
      [
        {
          id: String(task.id),
          assigneeId: row.assignee_staff_id,
          plannedHours: row.planned_hours,
          sortOrder: row.sort_order,
          overrideDue: overrideDueForSync(task, row),
          notBefore: pin,
        },
      ],
      businessCalendar('marketing'),
    );
    if (!slot) return;
    await client.query(
      `UPDATE crm_impl_tasks
          SET scheduled_start_at = $2,
              scheduled_due_at = $3,
              deadline = $4::date,
              due_overridden = $5,
              updated_at = NOW()
        WHERE id = $1`,
      [task.id, slot.start.toISOString(), slot.due.toISOString(), slot.deadlineYmd, slot.overridden],
    );
  }

  async streamAttachment(
    taskId: number,
    submissionId: number,
    index: number,
    staffUser: StaffJwtPayload | undefined,
    viaInternal: boolean,
    res: Response,
    forceDownload = false,
  ): Promise<void> {
    const staffId = await this.actorStaffId(staffUser);
    const isCeo = await this.isCeoOrSuperAdmin(staffUser, viaInternal);
    const file = await this.taskPg.withClient(async (client) => {
      const task = await this.taskPg.loadTask(client, taskId);
      if (!task) throw new NotFoundException({ error: 'task_not_found' });
      const proj = await client.query(`SELECT marketing_leader_id FROM crm_impl_projects WHERE id = $1`, [
        task.project_id,
      ]);
      const leaderId = proj.rows[0]?.marketing_leader_id != null ? Number(proj.rows[0].marketing_leader_id) : null;
      const canSee = isCeo || staffId != null;
      const involved = staffId != null && (staffId === task.assignee_staff_id || staffId === leaderId);
      if (!canSee && !involved) throw new ForbiddenException({ error: 'missing_cap' });
      if (!isCeo && staffId == null) throw new ForbiddenException({ error: 'missing_cap' });
      const sub = await client.query(
        `SELECT attachments FROM crm_impl_task_submissions WHERE id = $1 AND task_id = $2`,
        [submissionId, taskId],
      );
      if (!sub.rows[0]) throw new NotFoundException({ error: 'submission_not_found' });
      const attachments = normalizeAttachmentList(sub.rows[0].attachments);
      const item = attachments[index];
      if (!item?.path) throw new NotFoundException({ error: 'file_not_found' });
      return { path: item.path, name: item.name || 'file', mime: item.mime || 'application/octet-stream' };
    });
    const abs = resolveTaskAttachmentFile(this.dataRoot(), taskId, file.path);
    if (!abs) throw new NotFoundException({ error: 'file_not_found' });
    const filename = file.name.replace(/["\r\n]/g, '') || 'file';
    if (!forceDownload && isMarkdownFile(file.mime, filename)) {
      const md = readFileSync(abs, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline');
      res.send(renderMarkdownHtml(md, filename, '?download=1'));
      return;
    }
    const disposition = forceDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Type', ensureUtf8Mime(file.mime, filename));
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    createReadStream(abs).pipe(res);
  }
}

function queueTaskFromRow(row: import('./impl-plan-pg.repository').ImplPlanRowRow) {
  const override = row.due_locked && row.deadline_at ? new Date(row.deadline_at) : null;
  return {
    id: String(row.id),
    assigneeId: row.assignee_staff_id,
    plannedHours: row.planned_hours,
    sortOrder: row.sort_order,
    overrideDue: override && !Number.isNaN(override.getTime()) ? override : null,
    predecessorIds: (row.predecessor_row_ids ?? []).map(String),
  };
}

async function predecessorsStillOpen(
  client: import('pg').PoolClient,
  predecessorIds: number[] | null | undefined,
): Promise<boolean> {
  const ids = predecessorIds ?? [];
  if (!ids.length) return false;
  const pred = await client.query(`SELECT id, status FROM crm_impl_tasks WHERE id = ANY($1::bigint[])`, [ids]);
  const statuses = ids.map((id) => {
    const row = pred.rows.find((item) => Number(item.id) === id);
    return row ? String(row.status) : 'MISSING';
  });
  return taskIsWaiting('CHO_NHAN', statuses);
}

async function latestPredecessorFinish(client: import('pg').PoolClient, taskId: number): Promise<Date | null> {
  const pred = await client.query(
    `SELECT p.status, p.scheduled_due_at, p.completed_at
       FROM crm_impl_tasks t
       JOIN crm_impl_tasks p ON p.id = ANY(t.predecessor_task_ids)
      WHERE t.id = $1`,
    [taskId],
  );
  let pin: Date | null = null;
  for (const row of pred.rows) {
    const finish =
      String(row.status) === 'HOAN_THANH' && row.completed_at
        ? new Date(row.completed_at)
        : row.scheduled_due_at
          ? new Date(row.scheduled_due_at)
          : null;
    if (!finish || Number.isNaN(finish.getTime())) continue;
    if (!pin || finish.getTime() > pin.getTime()) pin = finish;
  }
  return pin;
}

async function shiftDependentsOf(client: import('pg').PoolClient, finishedTaskId: number, finish: Date): Promise<void> {
  const deps = await client.query(
    `SELECT id, scheduled_start_at
       FROM crm_impl_tasks
      WHERE status = 'CHO_NHAN'
        AND predecessor_task_ids @> ARRAY[$1]::bigint[]`,
    [finishedTaskId],
  );
  for (const row of deps.rows) {
    const current = row.scheduled_start_at ? new Date(row.scheduled_start_at) : null;
    const next = shiftedStartAfterPredecessor(current && !Number.isNaN(current.getTime()) ? current : null, finish);
    if (!next) continue;
    await client.query(
      `UPDATE crm_impl_tasks
          SET scheduled_start_at = $2, updated_at = NOW()
        WHERE id = $1 AND status = 'CHO_NHAN'`,
      [row.id, next.toISOString()],
    );
  }
}

async function shiftUnacceptedStarts(client: import('pg').PoolClient, projectId: number): Promise<void> {
  const rows = await client.query(
    `SELECT t.id,
            t.scheduled_start_at,
            MAX(
              CASE
                WHEN p.status = 'HOAN_THANH' AND p.completed_at IS NOT NULL THEN p.completed_at
                ELSE p.scheduled_due_at
              END
            ) AS finish
       FROM crm_impl_tasks t
       JOIN crm_impl_tasks p ON p.id = ANY(t.predecessor_task_ids)
      WHERE t.project_id = $1
        AND t.status = 'CHO_NHAN'
      GROUP BY t.id, t.scheduled_start_at`,
    [projectId],
  );
  for (const row of rows.rows) {
    if (!row.finish) continue;
    const finish = new Date(row.finish);
    const current = row.scheduled_start_at ? new Date(row.scheduled_start_at) : null;
    const next = shiftedStartAfterPredecessor(current && !Number.isNaN(current.getTime()) ? current : null, finish);
    if (!next) continue;
    await client.query(
      `UPDATE crm_impl_tasks SET scheduled_start_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'CHO_NHAN'`,
      [row.id, next.toISOString()],
    );
  }
}

async function writeTaskPredecessors(
  client: import('pg').PoolClient,
  rows: import('./impl-plan-pg.repository').ImplPlanRowRow[],
  tasks: Array<{ id: number; source_key: string; plan_row_id: number | null; status: string }>,
): Promise<void> {
  const rowToTask = new Map<number, number>();
  const bySource = new Map<string, number>();
  for (const task of tasks) {
    if (task.status === 'HUY') continue;
    if (task.plan_row_id != null && !rowToTask.has(task.plan_row_id)) rowToTask.set(task.plan_row_id, task.id);
    if (task.source_key && !bySource.has(task.source_key)) bySource.set(task.source_key, task.id);
  }
  for (const row of rows) {
    const fromSource = bySource.get(planRowToSourceKey(row));
    const taskId = rowToTask.get(row.id) ?? fromSource;
    if (!taskId) continue;
    if (!rowToTask.has(row.id)) rowToTask.set(row.id, taskId);
  }
  for (const row of rows) {
    const taskId = rowToTask.get(row.id);
    if (!taskId) continue;
    const preds = predecessorTaskIdsForRow(row.id, row.predecessor_row_ids ?? [], rowToTask);
    await client.query(`UPDATE crm_impl_tasks SET predecessor_task_ids = $2::bigint[] WHERE id = $1`, [taskId, preds]);
  }
}

function existingPredecessorPin(
  row: import('./impl-plan-pg.repository').ImplPlanRowRow,
  approvedRows: import('./impl-plan-pg.repository').ImplPlanRowRow[],
  existingBySource: Map<string, TaskSyncExisting>,
): Date | null {
  const byId = new Map(approvedRows.map((item) => [item.id, item]));
  let pin: Date | null = null;
  for (const predId of row.predecessor_row_ids ?? []) {
    const pred = byId.get(predId);
    if (!pred) continue;
    const task = existingBySource.get(planRowToSourceKey(pred));
    if (!task) continue;
    const finish =
      task.status === 'HOAN_THANH' && task.completed_at
        ? new Date(task.completed_at)
        : task.scheduled_due_at
          ? new Date(task.scheduled_due_at)
          : null;
    if (!finish || Number.isNaN(finish.getTime())) continue;
    if (!pin || finish.getTime() > pin.getTime()) pin = finish;
  }
  return pin;
}

function normalizeAttachmentList(value: unknown): Array<{ name: string; mime: string | null; path: string | null }> {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? safeJsonArray(value)
      : [];
  return raw.map((item) => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    return {
      name: row.name != null ? String(row.name) : 'file',
      mime: row.mime != null ? String(row.mime) : null,
      path: row.path != null ? String(row.path) : null,
    };
  });
}

function safeJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatDeadline(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}