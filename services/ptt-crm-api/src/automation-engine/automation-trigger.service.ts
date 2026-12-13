import { Injectable, Logger } from '@nestjs/common';
import { concurrencyBlocked, executionIdempotencyKey } from './engine-policy.util';
import { AutomationEngineRepository } from './automation-engine.repository';
import { AutomationEvent } from './automation-event-bus';

@Injectable()
export class AutomationTriggerService {
  private readonly logger = new Logger(AutomationTriggerService.name);

  constructor(private readonly repo: AutomationEngineRepository) {}

  async handle(event: AutomationEvent): Promise<void> {
    const workflows = await this.repo.listActiveEventWorkflows(event.name);
    for (const workflow of workflows) {
      if (workflow.client_id && event.clientId && workflow.client_id !== event.clientId) continue;
      const limit = Number(workflow.definition_json.max_concurrent_per_customer ?? 1);
      const customerId = event.customerId ?? workflow.customer_id;
      const running = await this.repo.countRunning(customerId, workflow.id);
      if (concurrencyBlocked(running, Number.isFinite(limit) ? limit : 1)) {
        this.logger.warn(`concurrency cap workflow=${workflow.id} customer=${customerId ?? 'none'}`);
        continue;
      }
      const idempotencyKey = executionIdempotencyKey({
        workflowId: workflow.id,
        trigger: event.name,
        entityType: event.entityType,
        entityId: event.entityId,
        dedupe: typeof event.payload.dedupe === 'string' ? event.payload.dedupe : undefined,
      });
      const { row, created } = await this.repo.insertExecution({
        workflowId: workflow.id,
        clientId: workflow.client_id ?? event.clientId ?? null,
        customerId,
        projectId: event.projectId ?? workflow.project_id,
        entityType: event.entityType,
        entityId: event.entityId,
        idempotencyKey,
        context: { event: event.name, ...event.payload },
      });
      if (!row || !created) continue;
      const queued = await this.repo.enqueue(row.id, 0);
      if (!queued.queued) {
        this.logger.warn(`execution ${row.id} stored but not queued (${queued.reason ?? 'unknown'})`);
      }
    }
  }
}
