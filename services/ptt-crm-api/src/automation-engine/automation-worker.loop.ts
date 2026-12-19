import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { AppConfigService } from '../config/app-config.service';
import { evaluateBudget, BudgetCap, BudgetProvider } from './budget-guard.util';
import { cronMatchesVn, vnClock } from './cron-vn.util';
import { SeoLinkRepository } from '../seo-agent/seo-link.repository';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { executionIdempotencyKey } from './engine-policy.util';
import { AUTOMATION_QUEUE, AutomationEngineRepository } from './automation-engine.repository';
import { AutomationRunnerService } from './automation-runner.service';

@Injectable()
export class AutomationWorkerLoop implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationWorkerLoop.name);
  private boss: PgBoss | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly repo: AutomationEngineRepository,
    private readonly runner: AutomationRunnerService,
    private readonly links: SeoLinkRepository,
    private readonly notifications: StaffNotificationsRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    this.boss = new PgBoss({
      connectionString: this.config.databaseUrl,
      schema: 'pgboss',
      application_name: 'ptt-automation-worker',
      max: 2,
    });
    this.boss.on('error', (err) => this.logger.error(err.message));
    await this.boss.start();
    await this.boss.createQueue(AUTOMATION_QUEUE);
    await this.boss.work<{ executionId?: string }>(AUTOMATION_QUEUE, async (jobs) => {
      for (const job of jobs) {
        const executionId = job.data?.executionId;
        if (!executionId) continue;
        await this.runner.run(executionId);
      }
    });
    this.timer = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        this.logger.warn(err instanceof Error ? err.message : String(err));
      });
    }, 60_000);
    await this.tick();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.boss?.stop({ graceful: true, timeout: 10_000 });
  }

  private async tick(now = new Date()): Promise<void> {
    const expired = await this.links.expireTogether();
    const users = await this.repo.approverUserIds();
    for (const item of expired.expiring) {
      for (const userId of users) {
        await this.notifications.create({
          user_id: userId,
          kind: 'seo_item_expiring',
          title: item.title,
          body: 'Đề xuất còn dưới 12 giờ.',
          link_href: `/seo/agent/items/${item.id}`,
          meta_json: { item_id: item.id },
        });
      }
    }
    await this.repo.expireApprovals();
    const clock = vnClock(now);
    if (clock.hour === 0 && clock.minute === 5) {
      const waiting = await this.links.listWaitingBudget();
      const caps = (await this.repo.listCaps()).map((row) => ({
        scope: String(row.scope) as BudgetCap['scope'],
        scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
        provider: String(row.provider) as BudgetProvider,
        dailyCapUsd: row.daily_cap_usd == null ? null : Number(row.daily_cap_usd),
        monthlyCapUsd: row.monthly_cap_usd == null ? null : Number(row.monthly_cap_usd),
        active: row.active !== false,
      }));
      for (const row of waiting) {
        const decision = evaluateBudget({
          provider: row.provider as BudgetProvider,
          costUsd: row.costUsd,
          customerId: row.customerId,
          projectId: row.projectId,
          caps,
          spend: {
            global: await this.repo.spend('global', null, row.provider),
            customer: row.customerId ? await this.repo.spend('customer', row.customerId, row.provider) : null,
            project: row.projectId ? await this.repo.spend('project', row.projectId, row.provider) : null,
          },
        });
        if (!decision.allow) continue;
        await this.links.markRequeued(row.id);
        await this.repo.enqueue(row.id, 0);
      }
    }
    const minute = now.toISOString().slice(0, 16);
    const workflows = await this.repo.listActiveSchedules();
    let matched = 0;
    for (const workflow of workflows) {
      const cron = String(workflow.definition_json.cron ?? '').trim();
      if (!cron || !cronMatchesVn(cron, now)) continue;
      matched += 1;
      const { row, created } = await this.repo.insertExecution({
        workflowId: workflow.id,
        clientId: workflow.client_id,
        customerId: workflow.customer_id,
        projectId: workflow.project_id,
        entityType: 'schedule',
        entityId: minute,
        idempotencyKey: executionIdempotencyKey({
          workflowId: workflow.id,
          trigger: 'schedule',
          entityType: 'schedule',
          entityId: minute,
        }),
        context: { event: 'schedule', cron, minute },
      });
      if (row && created) await this.repo.enqueue(row.id, 0);
    }
    // One line per tick so a missed schedule can be traced in the journal. Cron is evaluated in Asia/Ho_Chi_Minh.
    this.logger.log(`schedule tick ${minute}Z (vn ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}): active=${workflows.length} matched=${matched}`);
  }
}
