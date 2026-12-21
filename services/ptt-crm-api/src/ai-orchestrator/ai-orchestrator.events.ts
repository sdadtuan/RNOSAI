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

export type AiOrchWakeEvent = {
  leadId: number;
  reason: string;
};

const AI_ORCH_WAKE = 'ai_orch_wake';

export function emitAiOrchWake(evt: AiOrchWakeEvent): void {
  try {
    if (bus.listenerCount(AI_ORCH_WAKE) > 0) bus.emit(AI_ORCH_WAKE, evt);
  } catch {
    /* never break the caller flow */
  }
}

export function onAiOrchWake(listener: (evt: AiOrchWakeEvent) => void): () => void {
  bus.on(AI_ORCH_WAKE, listener);
  return () => bus.off(AI_ORCH_WAKE, listener);
}

export type AiImplTaskWakeEvent = { taskId: number; reason: string };

const AI_IMPL_TASK_WAKE = 'ai_impl_task_wake';

/** Ask AiImplTaskWorker to look for work right away (e.g. CEO clicked "Trả sửa"). */
export function emitAiImplTaskWake(evt: AiImplTaskWakeEvent): void {
  try {
    if (bus.listenerCount(AI_IMPL_TASK_WAKE) > 0) bus.emit(AI_IMPL_TASK_WAKE, evt);
  } catch {
    /* never break the review flow */
  }
}

export function onAiImplTaskWake(listener: (evt: AiImplTaskWakeEvent) => void): () => void {
  bus.on(AI_IMPL_TASK_WAKE, listener);
  return () => bus.off(AI_IMPL_TASK_WAKE, listener);
}
