import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { AppConfigService } from '../config/app-config.service';
import { cronMatchesVn } from './cron-vn.util';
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

  private async tick(): Promise<void> {
    await this.repo.expireApprovals();
    const now = new Date();
    const minute = now.toISOString().slice(0, 16);
    const workflows = await this.repo.listActiveSchedules();
    for (const workflow of workflows) {
      const cron = String(workflow.definition_json.cron ?? '').trim();
      if (!cron || !cronMatchesVn(cron, now)) continue;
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
  }
}
