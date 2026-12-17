import { EventEmitter } from 'events';

/**
 * Tiny in-process bus so LeadsModule can notify the orchestrator about status changes
 * without a module import cycle (LeadsModule → AiOrchestratorModule → ProposalsModule → … → LeadsModule).
 */
export type LeadStatusChangedEvent = {
  leadId: number;
  prevStatus: string | null;
  nextStatus: string | null;
  actor: string;
};

const LEAD_STATUS_CHANGED = 'lead_status_changed';
const bus = new EventEmitter();
bus.setMaxListeners(20);

export function emitLeadStatusChanged(evt: LeadStatusChangedEvent): void {
  try {
    if (bus.listenerCount(LEAD_STATUS_CHANGED) > 0) bus.emit(LEAD_STATUS_CHANGED, evt);
  } catch {
    /* never break the lead patch flow */
  }
}

export function onLeadStatusChanged(listener: (evt: LeadStatusChangedEvent) => void): () => void {
  bus.on(LEAD_STATUS_CHANGED, listener);
  return () => bus.off(LEAD_STATUS_CHANGED, listener);
}
