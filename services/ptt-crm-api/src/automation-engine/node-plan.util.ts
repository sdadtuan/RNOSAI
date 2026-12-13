import { IMPLEMENTED_NODE_TYPES, isLeadUpdateField } from './engine-policy.util';
import { isSeoNodeType } from '../seo-agent/seo-providers';

export interface PlanNodeInput {
  node_type: string;
  node_key: string;
  config_json: Record<string, unknown>;
  next_node_key: string | null;
}

export type NodePlan =
  | { kind: 'continue'; output: Record<string, unknown>; nextKey: string | null }
  | { kind: 'delay'; delaySeconds: number; nextKey: string | null }
  | { kind: 'approval'; title: string; summary: string; nextKey: string | null }
  | { kind: 'update_field'; field: string; value: string; nextKey: string | null }
  | { kind: 'webhook'; url: string; nextKey: string | null }
  | { kind: 'seo'; nodeType: string; nextKey: string | null }
  | { kind: 'not_implemented'; nodeType: string }
  | { kind: 'invalid'; error: string };

export function isBillableNode(config: Record<string, unknown>): boolean {
  return config.billable === true || (typeof config.provider === 'string' && config.provider.trim() !== '');
}

export function estimatedCostUsd(config: Record<string, unknown>): number {
  const raw = Number(config.estimated_cost_usd ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function readPath(context: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => {
    if (!current || typeof current !== 'object') return undefined;
    return (current as Record<string, unknown>)[key];
  }, context);
}

export function planNode(node: PlanNodeInput, context: Record<string, unknown>): NodePlan {
  if (!(IMPLEMENTED_NODE_TYPES as readonly string[]).includes(node.node_type)) {
    return { kind: 'not_implemented', nodeType: node.node_type };
  }
  const config = node.config_json ?? {};
  if (node.node_type === 'trigger') {
    return { kind: 'continue', output: { event: config.event ?? null }, nextKey: node.next_node_key };
  }
  if (node.node_type === 'condition') {
    const path = String(config.path ?? '').trim();
    const op = String(config.op ?? 'eq');
    const actual = path ? readPath(context, path) : undefined;
    const expected = config.value;
    let matched = false;
    if (op === 'exists') matched = actual != null && actual !== '';
    else if (op === 'neq') matched = String(actual ?? '') !== String(expected ?? '');
    else matched = String(actual ?? '') === String(expected ?? '');
    const nextKey = matched ? node.next_node_key : (typeof config.else_node_key === 'string' ? config.else_node_key : null);
    if (!matched && !nextKey) return { kind: 'continue', output: { matched: false, stopped: true }, nextKey: null };
    return { kind: 'continue', output: { matched }, nextKey };
  }
  if (node.node_type === 'delay') {
    const seconds = Number(config.delay_seconds ?? 0);
    const minutes = Number(config.delay_minutes ?? 0);
    const days = Number(config.delay_days ?? 0);
    const delaySeconds = (Number.isFinite(seconds) ? seconds : 0)
      + (Number.isFinite(minutes) ? minutes * 60 : 0)
      + (Number.isFinite(days) ? days * 86400 : 0);
    if (delaySeconds <= 0) return { kind: 'invalid', error: 'delay_required' };
    return { kind: 'delay', delaySeconds, nextKey: node.next_node_key };
  }
  if (node.node_type === 'update_field') {
    const field = String(config.field ?? '').trim();
    if (!isLeadUpdateField(field)) return { kind: 'invalid', error: 'field_not_whitelisted' };
    return { kind: 'update_field', field, value: String(config.value ?? ''), nextKey: node.next_node_key };
  }
  if (node.node_type === 'approval') {
    return {
      kind: 'approval',
      title: String(context.seo_approval_title ?? config.title ?? 'Duyệt automation'),
      summary: String(context.seo_approval_summary ?? config.summary ?? ''),
      nextKey: node.next_node_key,
    };
  }
  if (isSeoNodeType(node.node_type)) {
    return { kind: 'seo', nodeType: node.node_type, nextKey: node.next_node_key };
  }
  const url = String(config.url ?? '').trim();
  if (!url) return { kind: 'invalid', error: 'webhook_url_required' };
  return { kind: 'webhook', url, nextKey: node.next_node_key };
}
