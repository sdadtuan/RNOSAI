import { Injectable, Logger } from '@nestjs/common';
import { crmRuleScoreEnabled } from '../meta-agent/meta-agent-flags';
import { EnqueuedJob, JobQueueRepository } from '../webhooks/job-queue.repository';

/** W4.4: enqueue Python rule scoring after Nest createLead. Flag off writes nothing. */
@Injectable()
export class CrmRuleScoreEnqueueService {
  private readonly logger = new Logger(CrmRuleScoreEnqueueService.name);

  constructor(private readonly jobQueue: JobQueueRepository) {}

  async enqueueAfterLeadCreated(input: {
    leadId: number;
    clientId?: string | null;
    correlationId?: string | null;
  }): Promise<EnqueuedJob | null> {
    if (!crmRuleScoreEnabled()) return null;
    try {
      const job = await this.jobQueue.enqueueCrmLeadRuleScoreJob({
        leadId: input.leadId,
        clientId: input.clientId,
        correlationId: input.correlationId ?? undefined,
      });
      if (job?.created) this.logger.debug(`crm_lead_rule_score enqueued lead=${input.leadId}`);
      return job;
    } catch (err) {
      this.logger.warn(`crm_lead_rule_score enqueue skipped lead=${input.leadId}: ${String(err)}`);
      return null;
    }
  }
}
