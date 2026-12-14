import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AutomationEvent, AutomationEventBus } from './automation-event-bus';
import { AutomationTriggerService } from './automation-trigger.service';

@Injectable()
export class AutomationEventDispatcher implements OnModuleInit {
  private readonly logger = new Logger(AutomationEventDispatcher.name);

  constructor(
    private readonly bus: AutomationEventBus,
    private readonly triggers: AutomationTriggerService,
  ) {}

  onModuleInit(): void {
    const accept = (event: AutomationEvent) => {
      void this.triggers.handle(event).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`automation event ${event.name} failed: ${message}`);
      });
    };
    this.bus.on('lead.created', accept);
    this.bus.on('lead.status_changed', accept);
  }
}
