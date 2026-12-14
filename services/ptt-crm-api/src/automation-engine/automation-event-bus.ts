import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';

export interface AutomationEvent {
  name: 'lead.created' | 'lead.status_changed';
  entityType: string;
  entityId: string;
  clientId?: string | null;
  customerId?: string | null;
  projectId?: string | null;
  payload: Record<string, unknown>;
}

@Injectable()
export class AutomationEventBus {
  private readonly emitter = new EventEmitter();

  publish(event: AutomationEvent): void {
    this.emitter.emit(event.name, event);
  }

  on(name: AutomationEvent['name'], handler: (event: AutomationEvent) => void): void {
    this.emitter.on(name, handler);
  }
}
