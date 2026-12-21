import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ImplProjectRrService, IMPL_PROJECT_RR_TICK_MS } from './impl-project-rr.service';

@Injectable()
export class ImplProjectRrWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImplProjectRrWorker.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(private readonly rr: ImplProjectRrService) {}

  onModuleInit(): void {
    if (process.env.PTT_IMPL_PROJECT_RR_WORKER === '0') {
      this.logger.warn('ImplProjectRrWorker disabled via PTT_IMPL_PROJECT_RR_WORKER=0');
      return;
    }
    this.timer = setInterval(() => void this.tick(), IMPL_PROJECT_RR_TICK_MS);
    setTimeout(() => void this.tick(), 25_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = new Date();
      const out = await this.rr.processExpiredInvites(now);
      if (out.expired > 0) {
        this.logger.log(
          `impl-project-rr expired=${out.expired} reinvited=${out.reinvited} escalated=${out.escalated}`,
        );
      }
      const heal = await this.rr.healStalledRrStarts(now);
      if (heal.healed > 0) {
        this.logger.log(`impl-project-rr heal stalled started=${heal.healed}`);
      }
    } catch (err) {
      this.logger.error(
        `ImplProjectRrWorker tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.ticking = false;
    }
  }
}