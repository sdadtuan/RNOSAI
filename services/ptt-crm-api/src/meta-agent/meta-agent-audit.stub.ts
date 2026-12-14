/**
 * Audit sink stub. B4 replaces NullAuditSink with meta_agent_audit_log.
 * recordAudit masks the event before the sink sees it. The default sink
 * discards the event and does not log it.
 */
import { maskText, maskValue } from './meta-agent-log-mask';

export interface AuditEvent {
  action: string;
  actor: string;
  objectRef: string;
  tenantId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  requestId?: string | null;
}

export interface AuditSink {
  record(event: AuditEvent): void;
}

export class NullAuditSink implements AuditSink {
  record(_event: AuditEvent): void {
    return undefined;
  }
}

export class ListAuditSink implements AuditSink {
  readonly events: AuditEvent[] = [];

  record(event: AuditEvent): void {
    this.events.push(event);
  }
}

let sink: AuditSink = new NullAuditSink();

export function getAuditSink(): AuditSink {
  return sink;
}

export function setAuditSink(next: AuditSink): void {
  sink = next;
}

export function maskAuditEvent(event: AuditEvent): AuditEvent {
  return {
    action: maskText(event.action),
    actor: maskText(event.actor),
    objectRef: maskText(event.objectRef),
    tenantId: event.tenantId == null ? event.tenantId : maskText(event.tenantId),
    before: event.before == null ? event.before : (maskValue(event.before) as Record<string, unknown>),
    after: event.after == null ? event.after : (maskValue(event.after) as Record<string, unknown>),
    requestId: event.requestId == null ? event.requestId : maskText(event.requestId),
  };
}

export function auditEventForLog(event: AuditEvent): string {
  return JSON.stringify(maskAuditEvent(event));
}

export function recordAudit(event: AuditEvent, target: AuditSink = sink): AuditEvent {
  const masked = maskAuditEvent(event);
  target.record(masked);
  return masked;
}
