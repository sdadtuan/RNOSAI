import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { formatImplPlanTimestamp } from './impl-plan-date.util';
import { acceptOverdue, reviewOverdue } from './impl-task.util';

export const IMPL_TASK_WORKER_TICK_MS = 5 * 60 * 1000;

@Injectable()
export class ImplTaskWorker implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(ImplTaskWorker.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly notifications: StaffNotificationsRepository,
  ) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleInit(): void {
    if (process.env.PTT_IMPL_TASK_WORKER === '0') {
      this.logger.warn('ImplTaskWorker disabled via PTT_IMPL_TASK_WORKER=0');
      return;
    }
    this.timer = setInterval(() => void this.tick(), IMPL_TASK_WORKER_TICK_MS);
    setTimeout(() => void this.tick(), 40_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    void this.pool?.end();
    this.pool = null;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const now = new Date();
  let acceptWarn = 0;
  let reviewWarn = 0;
    try {
      const acceptRows = await this.db.query(
        `SELECT t.id, t.title, t.assignee_staff_id, t.accept_due_at, t.accepted_at, t.status,
                p.lead_id, p.marketing_leader_id
           FROM crm_impl_tasks t
           JOIN crm_impl_projects p ON p.id = t.project_id
          WHERE t.accept_overdue_warned_at IS NULL
            AND t.status = 'CHO_NHAN'
            AND t.accept_due_at IS NOT NULL
            AND t.accept_due_at < $1::timestamptz`,
        [now.toISOString()],
      );
      for (const row of acceptRows.rows) {
        const overdue = acceptOverdue(
          now,
          String(row.status),
          row.accept_due_at != null ? formatImplPlanTimestamp(row.accept_due_at) : null,
          row.accepted_at != null ? formatImplPlanTimestamp(row.accepted_at) : null,
        );
        if (!overdue) continue;
        await this.db.query(`UPDATE crm_impl_tasks SET accept_overdue_warned_at = $2 WHERE id = $1`, [
          row.id,
          now.toISOString(),
        ]);
        const leadId = Number(row.lead_id);
        const title = `Quá hạn nhận việc: ${String(row.title ?? '')}`;
        const assignee = row.assignee_staff_id != null ? Number(row.assignee_staff_id) : null;
        const leader = row.marketing_leader_id != null ? Number(row.marketing_leader_id) : null;
        if (assignee) await this.notifyStaff(assignee, title, 'Vui lòng nhận việc sớm.', leadId);
        if (leader) await this.notifyStaff(leader, title, 'Assignee chưa nhận việc đúng SLA.', leadId);
        acceptWarn += 1;
      }

      const reviewRows = await this.db.query(
        `SELECT s.id AS submission_id, s.review_due_at, s.review_status,
                t.id AS task_id, t.title, p.lead_id, p.marketing_leader_id
           FROM crm_impl_task_submissions s
           JOIN crm_impl_tasks t ON t.id = s.task_id
           JOIN crm_impl_projects p ON p.id = t.project_id
          WHERE s.review_overdue_warned_at IS NULL
            AND s.review_status = 'pending'
            AND s.review_due_at IS NOT NULL
            AND s.review_due_at < $1::timestamptz`,
        [now.toISOString()],
      );
      for (const row of reviewRows.rows) {
        if (
          !reviewOverdue(
            now,
            String(row.review_status),
            row.review_due_at != null ? formatImplPlanTimestamp(row.review_due_at) : null,
          )
        ) {
          continue;
        }
        await this.db.query(`UPDATE crm_impl_task_submissions SET review_overdue_warned_at = $2 WHERE id = $1`, [
          row.submission_id,
          now.toISOString(),
        ]);
        const leadId = Number(row.lead_id);
        const leader = row.marketing_leader_id != null ? Number(row.marketing_leader_id) : null;
        if (leader) {
          await this.notifyStaff(leader, 'Quá hạn duyệt nghiệm thu', String(row.title ?? ''), leadId);
        }
        reviewWarn += 1;
      }

      if (acceptWarn > 0 || reviewWarn > 0) {
        this.logger.log(`impl-task-worker accept_warn=${acceptWarn} review_warn=${reviewWarn}`);
      }
    } catch (err) {
      this.logger.error(`ImplTaskWorker tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.ticking = false;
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
}