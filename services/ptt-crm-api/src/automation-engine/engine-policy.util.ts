import { SEO_NODE_TYPES } from '../seo-agent/seo-providers';

export const LEAD_UPDATE_FIELDS = ['source', 'channel'] as const;
export type LeadUpdateField = (typeof LEAD_UPDATE_FIELDS)[number];

export const IMPLEMENTED_NODE_TYPES = [
  'trigger',
  'condition',
  'delay',
  'update_field',
  'approval',
  'webhook',
  ...SEO_NODE_TYPES,
] as const;

/** Seconds passed to pg-boss as startAfter. Negative delays do not run immediately via a negative interval. */
export function queueStartAfterSeconds(delaySeconds: number): number {
  if (!Number.isFinite(delaySeconds)) return 0;
  return Math.max(0, Math.floor(delaySeconds));
}

export function retryDelayMs(attempt: number, baseMs: number): number {
  const n = Math.max(1, Math.floor(attempt));
  const base = Math.max(0, baseMs);
  return base * 2 ** (n - 1);
}

export function executionIdempotencyKey(parts: {
  workflowId: string;
  trigger: string;
  entityType: string;
  entityId: string;
  dedupe?: string;
}): string {
  return [parts.workflowId, parts.trigger, parts.entityType, parts.entityId, parts.dedupe ?? ''].join(':').slice(0, 128);
}

export function workflowInClientScope(
  workflow: { client_id: string | null },
  allowedClientIds: string[] | undefined,
): boolean {
  if (!allowedClientIds) return true;
  // Drafts created before a client is chosen have no client_id. They stay visible.
  // A workflow bound to another client stays hidden.
  if (!workflow.client_id) return true;
  return allowedClientIds.includes(workflow.client_id);
}

export function isLeadUpdateField(field: string): field is LeadUpdateField {
  return (LEAD_UPDATE_FIELDS as readonly string[]).includes(field);
}

export function eventMatchesWorkflow(
  workflow: { status: string; trigger_type: string; definition_json: Record<string, unknown> },
  eventName: string,
): boolean {
  if (workflow.status !== 'active' || workflow.trigger_type !== 'event') return false;
  const configured = String(workflow.definition_json.trigger_event ?? 'lead.created').trim();
  return configured === eventName;
}

export function concurrencyBlocked(running: number, limit: number): boolean {
  return running >= Math.max(1, limit);
}
