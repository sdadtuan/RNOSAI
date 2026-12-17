import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AiOrchestratorRepository } from './ai-orchestrator.repository';
import { AiOrchestratorService } from './ai-orchestrator.service';

/** Worker is on unless PTT_AI_ORCH_WORKER=0. Polls due runs (async content/image/video jobs, retries). */
export function isAiOrchWorkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.PTT_AI_ORCH_WORKER ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

@Injectable()
export class AiOrchestratorWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiOrchestratorWorker.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(
    private readonly repo: AiOrchestratorRepository,
    private readonly service: AiOrchestratorService,
  ) {}

  onModuleInit(): void {
    if (!isAiOrchWorkerEnabled()) {
      this.logger.log('AiOrchestratorWorker off (PTT_AI_ORCH_WORKER=0)');
      return;
    }
    const tickMs = Math.max(5_000, Number(process.env.PTT_AI_ORCH_TICK_MS ?? 15_000) || 15_000);
    this.timer = setInterval(() => void this.tick(), tickMs);
    setTimeout(() => void this.tick(), 10_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let processed = 0;
    try {
      const ids = await this.repo.claimDueRuns(5, 600);
      for (const id of ids) {
        try {
          await this.service.processRun(id);
          processed += 1;
        } catch (err) {
          this.logger.warn('run ' + id + ' failed: ' + ((err as Error)?.message ?? err));
        } finally {
          await this.repo.releaseLease(id).catch(() => undefined);
        }
      }
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (!/ECONNREFUSED|does not exist/i.test(msg)) this.logger.warn('tick failed: ' + msg);
    } finally {
      this.ticking = false;
    }
    return processed;
  }
}
